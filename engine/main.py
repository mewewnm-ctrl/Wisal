
from io import BytesIO
from threading import Lock
import base64

import cv2
import numpy as np
from PIL import Image, ImageOps, ImageDraw, ImageFont

from fastapi import FastAPI, UploadFile, File, HTTPException
from pydantic import BaseModel
from rapidocr import RapidOCR

import arabic_reshaper
from bidi.algorithm import get_display


app = FastAPI(
    title="Wisal Image Engine",
    version="2.0.0"
)

MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_PIXELS = 30_000_000

ocr_engine = None
ocr_lock = Lock()


class TranslationItem(BaseModel):
    order: int
    arabic: str


class RenderRequest(BaseModel):
    image: str
    translations: list[TranslationItem]


def get_ocr_engine():
    global ocr_engine

    if ocr_engine is None:
        with ocr_lock:
            if ocr_engine is None:
                ocr_engine = RapidOCR()

    return ocr_engine


def load_image(raw):
    try:
        with Image.open(BytesIO(raw)) as source:
            if source.width * source.height > MAX_PIXELS:
                raise ValueError("Image too large")

            image = ImageOps.exif_transpose(source).convert("RGB")
            return image.copy()

    except Exception as error:
        raise HTTPException(
            status_code=400,
            detail="Invalid image"
        ) from error


def detect_text(image):
    width, height = image.size

    image_array = np.asarray(image)

    result = get_ocr_engine()(image_array)

    if result.boxes is None or result.txts is None:
        return []

    items = []

    for polygon, text, score in zip(
        result.boxes,
        result.txts,
        result.scores
    ):
        text = str(text).strip()

        if not text:
            continue

        points = [
            [float(p[0]), float(p[1])]
            for p in polygon
        ]

        xs = [p[0] for p in points]
        ys = [p[1] for p in points]

        x1 = max(0, int(min(xs)))
        y1 = max(0, int(min(ys)))
        x2 = min(width, int(max(xs)))
        y2 = min(height, int(max(ys)))

        if x2 <= x1 or y2 <= y1:
            continue

        items.append({
            "order": 0,
            "text": text,
            "confidence": float(score),
            "rect": {
                "x": x1,
                "y": y1,
                "width": x2 - x1,
                "height": y2 - y1
            }
        })

    items.sort(
        key=lambda item: (
            round(item["rect"]["y"] / max(height, 1) * 100),
            -item["rect"]["x"]
        )
    )

    for index, item in enumerate(items, 1):
        item["order"] = index

    return items


def create_mask(image_size, items):
    width, height = image_size

    mask = np.zeros((height, width), dtype=np.uint8)

    for item in items:
        rect = item["rect"]

        x = rect["x"]
        y = rect["y"]
        w = rect["width"]
        h = rect["height"]

        # Expand the text region slightly.
        px = max(3, int(w * 0.10))
        py = max(3, int(h * 0.20))

        x1 = max(0, x - px)
        y1 = max(0, y - py)
        x2 = min(width, x + w + px)
        y2 = min(height, y + h + py)

        cv2.rectangle(
            mask,
            (x1, y1),
            (x2, y2),
            255,
            thickness=-1
        )

    return mask


def remove_text(image, items):
    if not items:
        return image

    source = np.array(image.convert("RGB"))

    mask = create_mask(image.size, items)

    repaired = cv2.inpaint(
        source,
        mask,
        3,
        cv2.INPAINT_TELEA
    )

    return Image.fromarray(repaired)


def get_font(size):
    candidates = [
        "/usr/share/fonts/truetype/noto/NotoNaskhArabic-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/freefont/FreeSans.ttf"
    ]

    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue

    return ImageFont.load_default()


def shape_arabic(text):
    reshaped = arabic_reshaper.reshape(text)
    return get_display(reshaped)


def draw_translation(draw, rect, text):
    x = rect["x"]
    y = rect["y"]
    w = rect["width"]
    h = rect["height"]

    padding = max(2, int(h * 0.12))

    max_width = max(10, w - padding * 2)
    max_height = max(10, h - padding * 2)

    font_size = max(10, int(h * 0.75))

    while font_size > 8:
        font = get_font(font_size)

        display_text = shape_arabic(text)

        bbox = draw.textbbox(
            (0, 0),
            display_text,
            font=font,
            direction="rtl"
        )

        text_width = bbox[2] - bbox[0]
        text_height = bbox[3] - bbox[1]

        if (
            text_width <= max_width
            and text_height <= max_height
        ):
            break

        font_size -= 1

    draw.text(
        (x + w / 2, y + h / 2),
        display_text,
        font=font,
        fill=(20, 20, 20),
        anchor="mm",
        direction="rtl",
        align="center"
    )


def render_translations(image, items, translations):
    translation_map = {
        item.order: item.arabic.strip()
        for item in translations
        if item.arabic.strip()
    }

    repaired = remove_text(image, items)

    draw = ImageDraw.Draw(repaired)

    for item in items:
        arabic = translation_map.get(item["order"])

        if not arabic:
            continue

        draw_translation(
            draw,
            item["rect"],
            arabic
        )

    output = BytesIO()

    repaired.save(
        output,
        format="PNG",
        optimize=True
    )

    return output.getvalue()


@app.get("/")
def home():
    return {
        "service": "Wisal Image Engine",
        "status": "running",
        "version": "2.0.0"
    }


@app.get("/health")
def health():
    return {
        "status": "healthy",
        "ocr_loaded": ocr_engine is not None
    }


@app.post("/ocr")
async def detect_text_endpoint(
    file: UploadFile = File(...)
):
    raw = await file.read(MAX_IMAGE_BYTES + 1)

    if not raw:
        raise HTTPException(400, "Empty image")

    if len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(413, "Image too large")

    image = load_image(raw)

    items = detect_text(image)

    return {
        "status": "success" if items else "no_text",
        "image": {
            "width": image.width,
            "height": image.height
        },
        "count": len(items),
        "items": items
    }


@app.post("/render")
async def render_endpoint(
    file: UploadFile = File(...),
    translations: str = None
):
    import json

    raw = await file.read(MAX_IMAGE_BYTES + 1)

    if not raw or len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(400, "Invalid image")

    try:
        translation_data = json.loads(translations or "[]")

        translations_list = [
            TranslationItem(**item)
            for item in translation_data
        ]

    except Exception as error:
        raise HTTPException(
            status_code=400,
            detail="Invalid translations"
        ) from error

    image = load_image(raw)

    items = detect_text(image)

    rendered = render_translations(
        image,
        items,
        translations_list
    )

    return {
        "status": "success",
        "image": base64.b64encode(rendered).decode("utf-8"),
        "mimeType": "image/png",
        "detected": len(items)
    }
