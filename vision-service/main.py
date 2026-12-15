import base64
import io
import os
import re
from typing import List, Literal, Optional

import arabic_reshaper
import cv2
import numpy as np
import requests
import torch
from bidi.algorithm import get_display
from fastapi import FastAPI, HTTPException
from PIL import Image, ImageDraw, ImageFont
from pydantic import BaseModel, Field

USE_GPU = os.getenv("USE_GPU", "auto").lower() in ("1", "true", "yes") or (
    os.getenv("USE_GPU", "auto").lower() == "auto" and torch.cuda.is_available()
)
DEVICE = torch.device("cuda" if USE_GPU else "cpu")

# خط عربي يدعم HarfBuzz/FreeType بشكل سليم (ضع خطاً مثل NotoNaskhArabic أو Cairo في vision-service/fonts/)
FONT_PATH = os.getenv("ARABIC_FONT_PATH", "/usr/share/fonts/truetype/noto/NotoNaskhArabic-Regular.ttf")
LAMA_CKPT_PATH = os.getenv("LAMA_CKPT_PATH", "")  # اختياري: مسار وزن LaMa (.ckpt أو .pt)

app = FastAPI(title="Wisal Vision Typesetting Service", version="1.0.0")

# تحميل CRAFT عند الإقلاع مع fallback إلى الكشف المورفولوجي/PaddleOCR إذا لزم
craft_net = None
try:
    from craft_text_detector import Craft  # type: ignore

    craft_net = Craft(output_dir=None, crop_type="poly", cuda=USE_GPU)
except Exception as exc:
    print(f"[Wisal Vision] CRAFT init fallback: {exc}")

# تحميل PaddleOCR
from paddleocr import PaddleOCR  # type: ignore

ocr_engine = PaddleOCR(
    use_angle_cls=True,
    lang="en",
    use_gpu=USE_GPU,
    show_log=False,
)

# تحميل نموذج LaMa إن وُجد مساره
lama_model = None
if LAMA_CKPT_PATH and os.path.exists(LAMA_CKPT_PATH):
    try:
        lama_model = torch.jit.load(LAMA_CKPT_PATH, map_location=DEVICE)
        lama_model.eval()
        print(f"[Wisal Vision] Loaded LaMa model on {DEVICE}")
    except Exception as exc:
        print(f"[Wisal Vision] LaMa load failed, using OpenCV fallback: {exc}")


class TranslatedRegion(BaseModel):
    id: int
    box: List[int] = Field(..., min_length=4, max_length=4)  # [x1, y1, x2, y2]
    arabic: str
    bg_theme: Literal["light", "dark"] = "light"


class DetectRequest(BaseModel):
    image_url: str
    referer: Optional[str] = None


class DetectedBox(BaseModel):
    id: int
    box: List[int]
    text: str
    bg_theme: Literal["light", "dark"]


class DetectResponse(BaseModel):
    has_text: bool
    width: int
    height: int
    regions: List[DetectedBox]


class RenderRequest(BaseModel):
    image_url: str
    referer: Optional[str] = None
    regions: List[TranslatedRegion]
    inpaint_method: Literal["auto", "lama", "opencv"] = "auto"


class RenderResponse(BaseModel):
    image_base64: str
    mime_type: str = "image/png"
    inpaint_used: str


def fetch_image_cv(image_url: str, referer: Optional[str] = None) -> np.ndarray:
    headers = {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15",
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }
    if referer:
        headers["Referer"] = referer

    resp = requests.get(image_url, headers=headers, timeout=15)
    if resp.status_code != 200 or not resp.content:
        raise HTTPException(status_code=400, detail="تعذر تحميل صورة اللوحة")

    arr = np.frombuffer(resp.content, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="صورة غير صالحة")
    return img


def estimate_bg_theme(bgr: np.ndarray, box: List[int]) -> Literal["light", "dark"]:
    h, w, _ = bgr.shape
    x1, y1, x2, y2 = [
        max(0, min(w - 1, box[0])),
        max(0, min(h - 1, box[1])),
        max(0, min(w, box[2])),
        max(0, min(h, box[3])),
    ]
    if x2 <= x1 or y2 <= y1:
        return "light"

    crop = bgr[y1:y2, x1:x2]
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    border_mask = np.ones_like(gray, dtype=bool)
    if gray.shape[0] > 6 and gray.shape[1] > 6:
        border_mask[2:-2, 2:-2] = False
    vals = gray[border_mask] if np.any(border_mask) else gray.flatten()
    mean_luma = float(np.mean(vals)) if vals.size else 255.0
    return "dark" if mean_luma < 128.0 else "light"


def detect_text_regions(bgr: np.ndarray) -> List[DetectedBox]:
    h, w, _ = bgr.shape
    candidate_boxes: List[List[int]] = []

    if craft_net is not None:
        try:
            rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
            pred = craft_net.detect_text(rgb)
            polys = pred.get("boxes") or []
            for poly in polys:
                pts = np.array(poly, dtype=np.float32)
                if pts.size >= 8:
                    x1 = int(max(0, np.floor(np.min(pts[:, 0]))))
                    y1 = int(max(0, np.floor(np.min(pts[:, 1]))))
                    x2 = int(min(w, np.ceil(np.max(pts[:, 0]))))
                    y2 = int(min(h, np.ceil(np.max(pts[:, 1]))))
                    if (x2 - x1) >= 8 and (y2 - y1) >= 8:
                        candidate_boxes.append([x1, y1, x2, y2])
        except Exception as exc:
            print(f"[Wisal Vision] CRAFT detection error: {exc}")

    ocr_result = ocr_engine.ocr(bgr, cls=True)
    regions: List[DetectedBox] = []
    idx = 0

    lines = ocr_result[0] if ocr_result and isinstance(ocr_result[0], list) else []
    for line in lines:
        if not line or len(line) < 2:
            continue
        quad = line[0]
        rec_info = line[1]
        text = str(rec_info[0]).strip() if rec_info and rec_info[0] else ""
        conf = float(rec_info[1]) if rec_info and len(rec_info) > 1 else 0.0

        if not text or (conf < 0.45 and len(re.sub(r"[^A-Za-z0-9]", "", text)) == 0):
            continue

        pts = np.array(quad, dtype=np.float32)
        x1 = int(max(0, np.floor(np.min(pts[:, 0])) - 2))
        y1 = int(max(0, np.floor(np.min(pts[:, 1])) - 2))
        x2 = int(min(w, np.ceil(np.max(pts[:, 0])) + 2))
        y2 = int(min(h, np.ceil(np.max(pts[:, 1])) + 2))

        if x2 > x1 and y2 > y1:
            idx += 1
            regions.append(
                DetectedBox(
                    id=idx,
                    box=[x1, y1, x2, y2],
                    text=text,
                    bg_theme=estimate_bg_theme(bgr, [x1, y1, x2, y2]),
                )
            )

    for cbox in candidate_boxes:
        cx1, cy1, cx2, cy2 = cbox
        overlaps = False
        for r in regions:
            rx1, ry1, rx2, ry2 = r.box
            ix1, iy1 = max(cx1, rx1), max(cy1, ry1)
            ix2, iy2 = min(cx2, rx2), min(cy2, ry2)
            if ix2 > ix1 and iy2 > iy1:
                inter = (ix2 - ix1) * (iy2 - iy1)
                area = max(1, (cx2 - cx1) * (cy2 - cy1))
                if inter / area > 0.35:
                    overlaps = True
                    break
        if not overlaps:
            crop = bgr[cy1:cy2, cx1:cx2]
            sub = ocr_engine.ocr(crop, cls=True)
            sub_lines = sub[0] if sub and isinstance(sub[0], list) else []
            extracted = " ".join(
                str(item[1][0]).strip()
                for item in sub_lines
                if item and len(item) >= 2 and item[1] and item[1][0]
            ).strip()
            if extracted:
                idx += 1
                regions.append(
                    DetectedBox(
                        id=idx,
                        box=[cx1, cy1, cx2, cy2],
                        text=extracted,
                        bg_theme=estimate_bg_theme(bgr, [cx1, cy1, cx2, cy2]),
                    )
                )

    return regions


def build_stroke_mask(bgr: np.ndarray, boxes: List[List[int]]) -> np.ndarray:
    h, w, _ = bgr.shape
    mask = np.zeros((h, w), dtype=np.uint8)
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)

    strong_edges = cv2.Canny(gray, 90, 200)
    protected_edges = cv2.dilate(strong_edges, np.ones((3, 3), np.uint8), iterations=1)

    for box in boxes:
        x1, y1, x2, y2 = [
            max(0, min(w - 1, box[0])),
            max(0, min(h - 1, box[1])),
            max(0, min(w, box[2])),
            max(0, min(h, box[3])),
        ]
        if x2 <= x1 or y2 <= y1:
            continue

        roi_gray = gray[y1:y2, x1:x2]
        roi_edges = protected_edges[y1:y2, x1:x2]

        thresh_light = cv2.adaptiveThreshold(
            roi_gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 15, 8
        )
        thresh_dark = cv2.adaptiveThreshold(
            roi_gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 15, 8
        )

        border_luma = float(np.mean(roi_gray))
        strokes = thresh_light if border_luma >= 128 else thresh_dark
        strokes[roi_edges > 0] = 0

        dilated = cv2.dilate(strokes, np.ones((3, 3), np.uint8), iterations=1)
        mask[y1:y2, x1:x2] = np.maximum(mask[y1:y2, x1:x2], dilated)

    return mask


def lama_inpaint(bgr: np.ndarray, mask: np.ndarray) -> np.ndarray:
    assert lama_model is not None
    h, w, _ = bgr.shape
    pad_h = (8 - h % 8) % 8
    pad_w = (8 - w % 8) % 8

    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    m = (mask > 0).astype(np.float32)

    if pad_h > 0 or pad_w > 0:
        rgb = np.pad(rgb, ((0, pad_h), (0, pad_w), (0, 0)), mode="reflect")
        m = np.pad(m, ((0, pad_h), (0, pad_w)), mode="constant", constant_values=0.0)

    img_tensor = torch.from_numpy(rgb).permute(2, 0, 1).unsqueeze(0).to(DEVICE)
    mask_tensor = torch.from_numpy(m).unsqueeze(0).unsqueeze(0).to(DEVICE)

    with torch.no_grad():
        out = lama_model(img_tensor, mask_tensor)
        if isinstance(out, (tuple, list)):
            out = out[0]
        pred_np = out.squeeze(0).permute(1, 2, 0).clamp(0.0, 1.0).cpu().numpy()

    pred_np = pred_np[:h, :w, :]
    out_bgr = cv2.cvtColor((pred_np * 255.0).astype(np.uint8), cv2.COLOR_RGB2BGR)
    m_orig = (mask > 0)[:, :, None]
    return np.where(m_orig, out_bgr, bgr)


def opencv_inpaint(bgr: np.ndarray, mask: np.ndarray) -> np.ndarray:
    return cv2.inpaint(bgr, mask, inpaintRadius=4, flags=cv2.INPAINT_TELEA)


def shape_arabic_rtl(text: str) -> str:
    reshaped = arabic_reshaper.reshape(text.strip())
    return get_display(reshaped)


def load_arabic_font(size: int) -> ImageFont.FreeTypeFont:
    try:
        return ImageFont.truetype(FONT_PATH, size=max(10, size))
    except Exception:
        return ImageFont.load_default()


def wrap_arabic_lines(
    draw: ImageDraw.ImageDraw,
    text: str,
    max_width: int,
    font: ImageFont.FreeTypeFont,
) -> List[str]:
    words = text.strip().split()
    if not words:
        return []

    lines: List[str] = []
    current = words[0]

    for word in words[1:]:
        candidate = f"{current} {word}"
        shaped = shape_arabic_rtl(candidate)
        bbox = draw.textbbox((0, 0), shaped, font=font)
        w_px = bbox[2] - bbox[0]
        if w_px <= max_width:
            current = candidate
        else:
            lines.append(current)
            current = word

    lines.append(current)
    return lines


def draw_arabic_in_box(
    pil_img: Image.Image,
    box: List[int],
    arabic_text: str,
    bg_theme: Literal["light", "dark"],
) -> None:
    if not arabic_text.strip():
        return

    w_img, h_img = pil_img.size
    x1, y1, x2, y2 = [
        max(0, min(w_img, box[0])),
        max(0, min(h_img, box[1])),
        max(0, min(w_img, box[2])),
        max(0, min(h_img, box[3])),
    ]
    box_w = max(24, x2 - x1)
    box_h = max(18, y2 - y1)

    pad_x = max(4, int(box_w * 0.08))
    pad_y = max(3, int(box_h * 0.08))
    avail_w = max(16, box_w - pad_x * 2)
    avail_h = max(14, box_h - pad_y * 2)

    draw = ImageDraw.Draw(pil_img)

    chosen_font = load_arabic_font(14)
    chosen_lines = wrap_arabic_lines(draw, arabic_text, avail_w, chosen_font)
    line_spacing = 4

    for size in range(min(36, max(12, int(box_h * 0.7))), 9, -1):
        font = load_arabic_font(size)
        lines = wrap_arabic_lines(draw, arabic_text, avail_w, font)
        if not lines:
            continue

        sample_bbox = draw.textbbox((0, 0), shape_arabic_rtl("ا"), font=font)
        single_h = max(10, sample_bbox[3] - sample_bbox[1])
        total_h = len(lines) * single_h + max(0, len(lines) - 1) * line_spacing

        max_line_w = 0
        for ln in lines:
            b = draw.textbbox((0, 0), shape_arabic_rtl(ln), font=font)
            max_line_w = max(max_line_w, b[2] - b[0])

        if total_h <= avail_h and max_line_w <= avail_w:
            chosen_font = font
            chosen_lines = lines
            line_spacing = max(2, int(size * 0.2))
            break

    if not chosen_lines:
        return

    line_metrics = []
    for ln in chosen_lines:
        shaped = shape_arabic_rtl(ln)
        b = draw.textbbox((0, 0), shaped, font=chosen_font)
        line_metrics.append((shaped, max(1, b[2] - b[0]), max(1, b[3] - b[1])))

    total_height = sum(m[2] for m in line_metrics) + line_spacing * (len(line_metrics) - 1)
    cursor_y = y1 + (box_h - total_height) / 2.0

    fill_color = (255, 255, 255, 255) if bg_theme == "dark" else (20, 18, 28, 255)
    stroke_color = (16, 15, 22, 255) if bg_theme == "dark" else (255, 255, 255, 255)

    for shaped_line, lw, lh in line_metrics:
        cursor_x = x1 + (box_w - lw) / 2.0
        draw.text(
            (cursor_x, cursor_y),
            shaped_line,
            font=chosen_font,
            fill=fill_color,
            stroke_width=1,
            stroke_fill=stroke_color,
        )
        cursor_y += lh + line_spacing


@app.post("/detect-ocr", response_model=DetectResponse)
def detect_ocr(req: DetectRequest):
    bgr = fetch_image_cv(req.image_url, req.referer)
    h, w, _ = bgr.shape
    regions = detect_text_regions(bgr)
    return DetectResponse(
        has_text=len(regions) > 0,
        width=w,
        height=h,
        regions=regions,
    )


@app.post("/inpaint-and-typeset", response_model=RenderResponse)
def inpaint_and_typeset(req: RenderRequest):
    bgr = fetch_image_cv(req.image_url, req.referer)
    boxes = [r.box for r in req.regions if r.arabic.strip()]

    if not boxes:
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        buf = io.BytesIO()
        Image.fromarray(rgb).save(buf, format="PNG", optimize=True)
        return RenderResponse(
            image_base64=base64.b64encode(buf.getvalue()).decode("utf-8"),
            inpaint_used="none",
        )

    mask = build_stroke_mask(bgr, boxes)

    if req.inpaint_method == "lama":
        if lama_model is None:
            raise HTTPException(status_code=400, detail="نموذج LaMa غير محمّل")
        cleaned_bgr = lama_inpaint(bgr, mask)
        used = "lama"
    elif req.inpaint_method == "opencv":
        cleaned_bgr = opencv_inpaint(bgr, mask)
        used = "opencv"
    else:
        if lama_model is not None:
            try:
                cleaned_bgr = lama_inpaint(bgr, mask)
                used = "lama"
            except Exception:
                cleaned_bgr = opencv_inpaint(bgr, mask)
                used = "opencv"
        else:
            cleaned_bgr = opencv_inpaint(bgr, mask)
            used = "opencv"

    rgb_cleaned = cv2.cvtColor(cleaned_bgr, cv2.COLOR_BGR2RGB)
    pil_img = Image.fromarray(rgb_cleaned).convert("RGBA")

    for r in req.regions:
        if r.arabic.strip():
            draw_arabic_in_box(pil_img, r.box, r.arabic, r.bg_theme)

    final_rgb = pil_img.convert("RGB")
    out_buf = io.BytesIO()
    final_rgb.save(out_buf, format="PNG", optimize=True)

    return RenderResponse(
        image_base64=base64.b64encode(out_buf.getvalue()).decode("utf-8"),
        inpaint_used=used,
    )
