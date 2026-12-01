import io
import os
import threading
from typing import Any

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from PIL import Image, UnidentifiedImageError
from pix2text import LatexOCR

MAX_IMAGE_BYTES = 4 * 1024 * 1024
DEVICE = os.getenv("PIX2TEXT_DEVICE", "cpu")
API_TOKEN = os.getenv("PIX2TEXT_API_TOKEN", "").strip()
MODEL: LatexOCR | None = None
MODEL_LOCK = threading.Lock()

app = FastAPI(title="PQGuide Pix2Text Formula OCR", version="1.0.0")


@app.on_event("startup")
def load_model() -> None:
    global MODEL
    if not API_TOKEN:
        raise RuntimeError("PIX2TEXT_API_TOKEN must be configured before the service starts.")
    MODEL = LatexOCR(device=DEVICE)


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": MODEL is not None, "engine": "pix2text", "device": DEVICE}


def recognize_formula(image: Image.Image) -> dict[str, Any]:
    if MODEL is None:
        raise RuntimeError("Pix2Text model has not finished loading.")
    with MODEL_LOCK:
        result = MODEL.recognize(image, use_post_process=True, return_text=False)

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


@app.post("/formula")
async def formula_ocr(
    image: UploadFile = File(...),
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    if API_TOKEN and authorization != f"Bearer {API_TOKEN}":
        raise HTTPException(status_code=401, detail="Unauthorized.")

    raw = await image.read(MAX_IMAGE_BYTES + 1)
    if not raw or len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Formula image is empty or too large.")

    try:
        picture = Image.open(io.BytesIO(raw)).convert("RGB")
    except (UnidentifiedImageError, OSError):
        raise HTTPException(status_code=415, detail="Unsupported or invalid formula image.")

    try:
        return await run_in_threadpool(recognize_formula, picture)
    except Exception as error:
        raise HTTPException(status_code=502, detail=f"Formula recognition failed: {str(error)[:180]}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app:app", host="0.0.0.0", port=8503)
