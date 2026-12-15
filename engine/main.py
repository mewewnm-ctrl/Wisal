
from io import BytesIO
from threading import Lock

import numpy as np
from PIL import Image, ImageOps
from fastapi import FastAPI, UploadFile, File, HTTPException
from rapidocr import RapidOCR

app = FastAPI(
    title="Wisal Image Engine",
    version="1.0.0"
)

MAX_IMAGE_BYTES = 12 * 1024 * 1024
MAX_PIXELS = 30_000_000

ocr_engine = None
ocr_lock = Lock()


def get_ocr_engine():
    global ocr_engine

    if ocr_engine is None:
        with ocr_lock:
            if ocr_engine is None:
                ocr_engine = RapidOCR()

    return ocr_engine


@app.get("/")
def home():
    return {
        "service": "Wisal Image Engine",
        "status": "running",
        "version": "1.0.0"
    }


@app.get("/health")
def health():
    return {
        "status": "healthy",
        "ocr_loaded": ocr_engine is not None
    }


@app.post("/ocr")
def detect_text(file: UploadFile = File(...)):

    if not file.filename:
        raise HTTPException(
            status_code=400,
            detail="Image filename is required"
        )

    raw = file.file.read(MAX_IMAGE_BYTES + 1)

    if not raw:
        raise HTTPException(
            status_code=400,
            detail="Empty image"
        )

    if len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Image exceeds 12 MB"
        )

    try:
        with Image.open(BytesIO(raw)) as source:

            if source.width * source.height > MAX_PIXELS:
                raise HTTPException(
                    status_code=413,
                    detail="Image dimensions are too large"
                )

            image = ImageOps.exif_transpose(source)
            image = image.convert("RGB")

            width, height = image.size

            image_array = np.asarray(image)

    except HTTPException:
        raise

    except Exception:
        raise HTTPException(
            status_code=400,
            detail="Invalid image file"
        )

    try:
        engine = get_ocr_engine()
        result = engine(image_array)

        boxes = result.boxes
        texts = result.txts
        scores = result.scores

        if boxes is None or texts is None:
            return {
                "status": "no_text",
                "image": {
                    "width": width,
                    "height": height
                },
                "count": 0,
                "items": []
            }

        items = []

        for polygon, text, score in zip(
            boxes, texts, scores
        ):
            text = str(text).strip()

            if not text:
                continue

            points = [
                [round(float(p[0]), 2),
                 round(float(p[1]), 2)]
                for p in polygon
            ]

            xs = [p[0] for p in points]
            ys = [p[1] for p in points]

            x1 = min(xs)
            y1 = min(ys)
            x2 = max(xs)
            y2 = max(ys)

            items.append({
                "text": text,
                "confidence": round(float(score), 4),
                "polygon": points,
                "rect": {
                    "x": round(x1, 2),
                    "y": round(y1, 2),
                    "width": round(x2 - x1, 2),
                    "height": round(y2 - y1, 2)
                },
                "normalized": {
                    "x": round(x1 / width, 5),
                    "y": round(y1 / height, 5),
                    "width": round((x2 - x1) / width, 5),
                    "height": round((y2 - y1) / height, 5)
                }
            })

        # Webtoon reading order: top to bottom.
        # For lines at similar heights, right to left.
        items.sort(
            key=lambda item: (
                round(item["rect"]["y"] / max(height, 1) * 100),
                -item["rect"]["x"]
            )
        )

        for index, item in enumerate(items, start=1):
            item["order"] = index

        return {
            "status": "success" if items else "no_text",
            "image": {
                "width": width,
                "height": height
            },
            "count": len(items),
            "items": items
        }

    except HTTPException:
        raise

    except Exception as error:
        print("Wisal OCR error:", str(error))

        raise HTTPException(
            status_code=500,
            detail="OCR processing failed"
        )
