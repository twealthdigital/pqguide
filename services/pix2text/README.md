# PQGuide Pix2Text Formula OCR

This is an optional, self-hosted formula-recognition service. It uses Pix2Text's dedicated `LatexOCR` model, not the full page-layout pipeline. The existing local formula parser remains the fallback when this service is not configured or a formula region is not recognized.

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

The PQGuide server checks both values before proxying a request. Requests are sent through `POST /api/documents/pix2text-formula`; the browser never receives the service token.

## API

- `GET /health`: reports whether the model finished loading.
- `POST /formula`: multipart field `image` (PNG, at most 4 MB); requires `Authorization: Bearer <token>`.

Successful responses return `latex`, `confidence` (when available), and `engine`.

## Notes

- Pix2Text is MIT-licensed. See https://github.com/breezedeus/Pix2Text and https://pypi.org/project/pix2text/.
- The score returned by the model is a model confidence estimate, not a measured document-level accuracy percentage.
- This service is optional. PQGuide does not claim 99% formula accuracy until a representative exam-paper benchmark demonstrates it.
