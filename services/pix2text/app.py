import io
import os
import threading
from typing import Any

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from PIL import Image, UnidentifiedImageError
from pix2text import LatexOCR, MathFormulaDetector

MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_IMAGE_PIXELS = 20_000_000
MAX_FORMULAS_PER_PAGE = 40
DEVICE = os.getenv("PIX2TEXT_DEVICE", "cpu")
API_TOKEN = os.getenv("PIX2TEXT_API_TOKEN", "").strip()
DETECTOR: MathFormulaDetector | None = None
RECOGNIZER: LatexOCR | None = None
MODEL_LOCK = threading.Lock()

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
app = FastAPI(title="PQGuide Pix2Text Formula OCR", version="1.1.0")


@app.on_event("startup")
def load_models() -> None:
    global DETECTOR, RECOGNIZER
    if not API_TOKEN:
        raise RuntimeError("PIX2TEXT_API_TOKEN must be configured before the service starts.")
    DETECTOR = MathFormulaDetector(device=DEVICE)
    RECOGNIZER = LatexOCR(device=DEVICE)


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "ok": DETECTOR is not None and RECOGNIZER is not None,
        "engine": "pix2text",
        "models": ["mfd-1.5", "mfr-1.5"],
        "device": DEVICE,
    }


def recognize_formula(image: Image.Image) -> dict[str, Any]:
    if RECOGNIZER is None:
        raise RuntimeError("Pix2Text formula recognizer has not finished loading.")
    with MODEL_LOCK:
        result = RECOGNIZER.recognize(image, use_post_process=True, return_text=False)

    if isinstance(result, list):
        result = result[0] if result else {}
    if isinstance(result, str):
        latex = result.strip()
        confidence = None
    elif isinstance(result, dict):
        latex = str(result.get("text") or "").strip()
        raw_score = result.get("score")
        confidence = float(raw_score) if isinstance(raw_score, (float, int)) else None
    else:
        latex = ""
        confidence = None

    return {
        "ok": bool(latex),
        "latex": latex,
        "confidence": confidence,
        "engine": "pix2text",
    }


def detect_formulas(image: Image.Image) -> dict[str, Any]:
    if DETECTOR is None or RECOGNIZER is None:
        raise RuntimeError("Pix2Text formula models have not finished loading.")

    source_width, source_height = image.size
    target_width = 768
    target_height = max(1, round(source_height * target_width / max(1, source_width)))
    with MODEL_LOCK:
        detections = DETECTOR(
            image.copy(),
            resized_shape=(target_height, target_width),
        ) or []

        candidates: list[tuple[str, tuple[int, int, int, int], Image.Image]] = []
        for item in detections[:MAX_FORMULAS_PER_PAGE]:
            if not isinstance(item, dict):
                continue
            formula_type = str(item.get("type") or "")
            if formula_type not in {"isolated", "embedding"}:
                continue
            polygon = item.get("box")
            try:
                x0 = max(0, min(source_width, int(polygon[0][0])))
                y0 = max(0, min(source_height, int(polygon[0][1])))
                x1 = max(x0, min(source_width, int(polygon[2][0])))
                y1 = max(y0, min(source_height, int(polygon[2][1])))
            except (TypeError, ValueError, IndexError):
                continue
            if x1 - x0 < 4 or y1 - y0 < 4:
                continue
            candidates.append((formula_type, (x0, y0, x1, y1), image.crop((x0, y0, x1, y1))))

        if not candidates:
            return {"ok": True, "engine": "pix2text", "formulas": []}

        try:
            recognized = RECOGNIZER.recognize(
                [candidate[2] for candidate in candidates],
                batch_size=4,
                use_post_process=True,
                return_text=False,
            )
            if isinstance(recognized, dict):
                recognized = [recognized]
            if not isinstance(recognized, list):
                recognized = []
        except Exception:
            # Keep MFD coordinates even if one batch of LaTeX decoding fails.
            recognized = []

    formulas: list[dict[str, Any]] = []
    for index, candidate in enumerate(candidates):
        result = recognized[index] if index < len(recognized) and isinstance(recognized[index], dict) else {}
        latex = str(result.get("text") or "").strip()
        raw_score = result.get("score")
        confidence = float(raw_score) if isinstance(raw_score, (float, int)) else 0.0
        x0, y0, x1, y1 = candidate[1]
        # Keep every detected region, even when MFR cannot decode it. PQGuide
        # needs the position to draw a red editable placeholder instead of dropping it.
        formulas.append({
            "type": candidate[0],
            "latex": latex,
            "confidence": confidence,
            "bbox": {
                "x": x0,
                "y": y0,
                "width": x1 - x0,
                "height": y1 - y0,
            },
        })

    return {"ok": True, "engine": "pix2text", "formulas": formulas}


def read_page_image(raw: bytes) -> Image.Image:
    if not raw or len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Formula image is empty or too large.")
    try:
        picture = Image.open(io.BytesIO(raw))
        if picture.format != "PNG":
            raise HTTPException(status_code=415, detail="Formula input must be PNG.")
        if picture.width * picture.height > MAX_IMAGE_PIXELS:
            raise HTTPException(status_code=413, detail="Formula image dimensions are too large.")
        picture.load()
        return picture.convert("RGB")
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        raise HTTPException(status_code=415, detail="Unsupported or invalid formula image.")


def authorize(authorization: str | None) -> None:
    if authorization != f"Bearer {API_TOKEN}":
        raise HTTPException(status_code=401, detail="Unauthorized.")


@app.post("/formula")
async def formula_ocr(
    image: UploadFile = File(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authorize(authorization)
    picture = read_page_image(await image.read(MAX_IMAGE_BYTES + 1))
    try:
        return await run_in_threadpool(recognize_formula, picture)
    except Exception as error:
        raise HTTPException(status_code=502, detail=f"Formula recognition failed: {str(error)[:180]}")


@app.post("/detect")
async def formula_detect(
    image: UploadFile = File(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    authorize(authorization)
    picture = read_page_image(await image.read(MAX_IMAGE_BYTES + 1))
    try:
        return await run_in_threadpool(detect_formulas, picture)
    except Exception as error:
        raise HTTPException(status_code=502, detail=f"Formula detection failed: {str(error)[:180]}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app:app", host="0.0.0.0", port=8503)
