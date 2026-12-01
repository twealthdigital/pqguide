# PQGuide Pix2Text Formula OCR

This is an optional, self-hosted formula-recognition service. It uses Pix2Text's dedicated math-formula detector (MFD) and `LatexOCR` recognizer (MFR), not the full document-layout pipeline. PQGuide submits a full canonical page to detect positioned formula regions, then uses individual formula crops as a fallback where the local parser finds an equation the page detector missed.

## Run with Docker

Build:

```bash
docker build -t pqguide-pix2text ./services/pix2text
```

Run the service with a long random token:

```bash
docker run --name pqguide-pix2text --restart unless-stopped \
  -p 8503:8503 \
  -e PIX2TEXT_DEVICE=cpu \
  -e PIX2TEXT_API_TOKEN="REPLACE_WITH_A_LONG_RANDOM_SECRET" \
  -v pqguide-pix2text-models:/root/.pix2text \
  pqguide-pix2text
```

The first startup downloads the formula model. The named volume keeps those model files between container restarts.

## Connect PQGuide

Configure these environment variables on the PQGuide server (not in browser code):

- `PIX2TEXT_SERVICE_URL`: the private or HTTPS base URL of the Pix2Text service, for example `https://your-private-service.example`.
- `PIX2TEXT_API_TOKEN`: the exact same secret supplied to the formula service.

The PQGuide server checks both values before proxying requests. The browser calls `POST /api/documents/pix2text-detect` for whole-page formula detection and `POST /api/documents/pix2text-formula` for an individual region. The browser never receives the service token.

## API

- `GET /health`: reports whether the model finished loading.
- `POST /formula`: multipart field `image` (PNG, at most 4 MB); recognizes one formula crop and returns LaTeX.
- `POST /detect`: multipart field `image` (PNG, at most 8 MB and 20 megapixels); finds isolated and inline formula regions on the page and recognizes each with LaTeX. Each result includes its source-image bounding box. Both endpoints require `Authorization: Bearer <token>`.

Successful responses return `latex`, `confidence` (when available), and `engine`.

## Notes

- Pix2Text is MIT-licensed. See https://github.com/breezedeus/Pix2Text and https://pypi.org/project/pix2text/.
- The score returned by the model is a model confidence estimate, not a measured document-level accuracy percentage.
- This service is optional. PQGuide does not claim 99% formula accuracy until a representative exam-paper benchmark demonstrates it.
