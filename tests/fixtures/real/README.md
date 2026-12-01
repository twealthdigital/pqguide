# Real OCR fixtures

Add each verified camera/photo scan as an image and a UTF-8 plain-text ground-truth file with the same basename:

```
tests/fixtures/real/
  exam_photo_01.jpg
  exam_photo_01.txt
  exam_photo_02.png
  exam_photo_02.txt
```

The `.txt` file must be a faithful transcription of all visible printed text, preserving question numbering and reading order. Do not use the scanner's own OCR output as ground truth.

The CI real-fixture benchmark runs local Tesseract only and reports CER and WER for every pair. To measure block positions, reading order and figure IoU on a real photo, additional manually verified bounding-box/layout ground truth is required; text-only truth cannot provide those metrics.
