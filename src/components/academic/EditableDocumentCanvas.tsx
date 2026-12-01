import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ExtractedFormula,
  ExtractedPageContent,
  ExtractedTable,
  ReconstructedBlock,
} from '../../core/types';
import { KatexFormula } from './AcademicContentRenderer';

type Box = { x: number; y: number; width: number; height: number };

type PositionedTextBox = {
  key: string;
  text: string;
  box: Box;
  confidence: number;
  uncertain: boolean;
  bold?: boolean;
  italic?: boolean;
  pointSize?: number;
};

function groupAdjacentUncertainWords(words: PositionedTextBox[]): PositionedTextBox[] {
  const ordered = [...words].sort((a, b) => {
    const ay = a.box.y + a.box.height / 2;
    const by = b.box.y + b.box.height / 2;
    return Math.abs(ay - by) > 3 ? ay - by : a.box.x - b.box.x;
  });
  const grouped: PositionedTextBox[] = [];

  for (const word of ordered) {
    const previous = grouped[grouped.length - 1];
    if (!word.uncertain || !previous?.uncertain) {
      grouped.push(word);
      continue;
    }

    const previousCenterY = previous.box.y + previous.box.height / 2;
    const wordCenterY = word.box.y + word.box.height / 2;
    const lineHeight = Math.max(previous.box.height, word.box.height);
    const gap = word.box.x - (previous.box.x + previous.box.width);
    const sameLine = Math.abs(previousCenterY - wordCenterY) <= Math.max(4, lineHeight * 0.45);
    const adjacent = gap >= -lineHeight * 0.2 && gap <= lineHeight * 0.95;

    if (!sameLine || !adjacent) {
      grouped.push(word);
      continue;
    }

    const x0 = Math.min(previous.box.x, word.box.x);
    const y0 = Math.min(previous.box.y, word.box.y);
    const x1 = Math.max(previous.box.x + previous.box.width, word.box.x + word.box.width);
    const y1 = Math.max(previous.box.y + previous.box.height, word.box.y + word.box.height);
    grouped[grouped.length - 1] = {
      key: previous.key.startsWith('uncertain-group:')
        ? previous.key + '|' + word.key
        : 'uncertain-group:' + previous.key + '|' + word.key,
      text: '',
      box: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
      confidence: Math.min(previous.confidence, word.confidence),
      uncertain: true,
    };
  }

  return grouped;
}

function overlapRatio(a: Box, b: Box): number {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return (width * height) / Math.max(1, Math.min(a.width * a.height, b.width * b.height));
}

function detectPageFormat(page: ExtractedPageContent, width: number, height: number): string {
  const sourceWidth = page.sourcePageWidth || width;
  const sourceHeight = page.sourcePageHeight || height;
  const longSide = Math.max(sourceWidth, sourceHeight);
  const shortSide = Math.min(sourceWidth, sourceHeight);
  const near = (value: number, target: number) => Math.abs(value - target) / target < 0.035;
  const isA3Points = near(longSide, 1191) && near(shortSide, 842);
  const isA4Points = near(longSide, 842) && near(shortSide, 595);
  // Raster pages often lack physical paper-size metadata.
  // A common 300-DPI A3 scan is about 4961 x 3508 px; an A4 scan
  // around 2480 x 3508 px should remain A4.
  const isA3Raster = !isA3Points && !isA4Points &&
    longSide >= 4500 && shortSide >= 3200;
  const size = isA3Points || isA3Raster ? 'A3' : isA4Points || longSide < 5000 ? 'A4' : 'Custom';
  return size + ' ' + (width > height ? 'landscape' : 'portrait');
}

function clampBox(box: Box, pageWidth: number, pageHeight: number): Box {
  const x = Math.max(0, Math.min(pageWidth, box.x));
  const y = Math.max(0, Math.min(pageHeight, box.y));
  return {
    x,
    y,
    width: Math.max(1, Math.min(pageWidth - x, box.width)),
    height: Math.max(1, Math.min(pageHeight - y, box.height)),
  };
}

function positionedStyle(box: Box, pageWidth: number, pageHeight: number): React.CSSProperties {
  return {
    position: 'absolute',
    left: ((box.x / pageWidth) * 100) + '%',
    top: ((box.y / pageHeight) * 100) + '%',
    width: ((box.width / pageWidth) * 100) + '%',
    height: ((box.height / pageHeight) * 100) + '%',
  };
}

function isTextUncertain(
  box: Box,
  confidence: number | undefined,
  spans: ExtractedPageContent['uncertainSpans']
): boolean {
  if (typeof confidence === 'number' && confidence < 62) return true;
  return (spans || []).some((span) => span.bbox && overlapRatio(box, {
    x: span.bbox.x0,
    y: span.bbox.y0,
    width: Math.max(1, span.bbox.x1 - span.bbox.x0),
    height: Math.max(1, span.bbox.y1 - span.bbox.y0),
  }) >= 0.35);
}

const PageText: React.FC<{
  text: string;
  box: Box;
  pageWidth: number;
  pageHeight: number;
  canvasScale: number;
  editing: boolean;
  uncertain: boolean;
  onTextChange: (value: string) => void;
  bold?: boolean;
  italic?: boolean;
  pointSize?: number;
}> = ({ text, box, pageWidth, pageHeight, canvasScale, editing, uncertain, onTextChange, bold, italic, pointSize }) => {
  const safeBox = clampBox(box, pageWidth, pageHeight);
  const fontSize = Math.max(5, (pointSize && pointSize > 0 ? pointSize : safeBox.height * 0.78) * canvasScale);
  if (uncertain) {
    return (
      <div
        aria-label="Unreadable text placeholder"
        title="Unreadable text. Select Edit document to fill it in."
        style={{ ...positionedStyle(safeBox, pageWidth, pageHeight), zIndex: 5, overflow: 'visible' }}
      >
        {editing ? (
          <input
            aria-label="Enter unreadable text"
            defaultValue={text}
            onChange={(event) => onTextChange(event.currentTarget.value)}
            className="h-full w-full min-w-0 bg-transparent px-0 text-red-700 outline-none"
            style={{
              fontSize,
              lineHeight: 1,
              border: 0,
              backgroundColor: '#FFFFFF',
              borderBottom: '1.5px solid #DC2626',
              borderRadius: 0,
              padding: 0,
            }}
          />
        ) : text.trim() ? (
          <span
            className="block whitespace-nowrap text-[#111111]"
            style={{
              fontSize,
              lineHeight: 1,
              fontFamily: 'Arial, Helvetica, sans-serif',
              fontWeight: bold ? 700 : 400,
              fontStyle: italic ? 'italic' : 'normal',
              overflow: 'visible',
            }}
          >
            {text}
          </span>
        ) : (
          <div className="absolute inset-0 bg-white">
            <div className="absolute inset-x-0 top-1/2 border-b-2 border-red-600" />
          </div>
        )}
      </div>
    );
  }

  return (
    <span
      contentEditable={editing}
      suppressContentEditableWarning
      spellCheck={false}
      onBlur={(event) => onTextChange(event.currentTarget.textContent || '')}
      title={editing ? 'Edit this text in place' : undefined}
      style={{
        ...positionedStyle(safeBox, pageWidth, pageHeight),
        zIndex: 4,
        display: 'block',
        overflow: 'visible',
        whiteSpace: 'pre',
        lineHeight: 1,
        fontSize,
        fontFamily: 'Arial, Helvetica, sans-serif',
        fontWeight: bold ? 700 : 400,
        fontStyle: italic ? 'italic' : 'normal',
        color: '#111111',
        outline: editing ? '1px dashed rgba(37,99,235,.5)' : 'none',
        cursor: editing ? 'text' : 'default',
        minWidth: '1px',
      }}
    >
      {text}
    </span>
  );
};

const VisualPlaceholder: React.FC<{
  id: string;
  box: Box;
  pageWidth: number;
  pageHeight: number;
  caption: string;
  uploadedUrl?: string;
  onUpload: (id: string, file: File) => void;
}> = ({ id, box, pageWidth, pageHeight, caption, uploadedUrl, onUpload }) => {
  const inputId = 'page-asset-' + id.replace(/[^a-zA-Z0-9_-]/g, '-');
  return (
    <div
      style={{
        ...positionedStyle(clampBox(box, pageWidth, pageHeight), pageWidth, pageHeight),
        zIndex: 2,
      }}
      className="flex min-h-[22px] min-w-[30px] items-center justify-center overflow-hidden border border-dashed border-[#777] bg-white/80"
    >
      {uploadedUrl ? (
        <img src={uploadedUrl} alt={caption || 'Uploaded document image'} className="h-full w-full object-contain" />
      ) : (
        <label htmlFor={inputId} className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-0.5 px-1 text-center text-[9px] font-semibold uppercase tracking-wide text-[#555]">
          <span>Upload</span>
          <span className="max-w-full truncate font-normal normal-case">{caption || 'Image / school emblem'}</span>
          <input
            id={inputId}
            type="file"
            accept="image/*"
            className="sr-only"
            onChange={(event) => {
              const file = event.currentTarget.files && event.currentTarget.files[0];
              if (file) onUpload(id, file);
              event.currentTarget.value = '';
            }}
          />
        </label>
      )}
    </div>
  );
};

type MathFieldElement = HTMLElement & { value: string };

const FormulaMathField: React.FC<{
  value: string;
  onChange: (value: string) => void;
}> = ({ value, onChange }) => {
  const fieldRef = useRef<MathFieldElement | null>(null);
  const changeRef = useRef(onChange);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');

  useEffect(() => {
    changeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    let active = true;
    import('mathlive')
      .then(() => {
        if (active) setStatus('ready');
      })
      .catch(() => {
        if (active) setStatus('failed');
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const field = fieldRef.current;
    if (status !== 'ready' || !field) return;
    field.value = value;
    const handleInput = () => changeRef.current(field.value);
    field.addEventListener('input', handleInput);
    return () => field.removeEventListener('input', handleInput);
  }, [status]);

  if (status === 'ready') {
    return React.createElement('math-field', {
      ref: (node: HTMLElement | null) => {
        fieldRef.current = node as MathFieldElement | null;
      },
      className: 'block h-full min-h-6 w-full bg-white text-black',
      'virtual-keyboard-mode': 'auto',
      'smart-fence': '',
      'aria-label': 'Edit mathematical formula',
      style: {
        minHeight: '100%',
        width: '100%',
        fontSize: 'clamp(10px, 1.35vw, 17px)',
        color: '#111111',
        background: '#FFFFFF',
      },
    });
  }

  return (
    <textarea
      aria-label="Edit formula in LaTeX"
      defaultValue={value}
      onChange={(event) => changeRef.current(event.currentTarget.value)}
      className="h-full w-full resize-none overflow-hidden bg-white/95 p-0.5 font-mono text-[10px] leading-tight text-[#111]"
      placeholder={status === 'loading' ? 'Loading math editor…' : 'Enter LaTeX'}
    />
  );
};

const FormulaRegion: React.FC<{
  formula: ExtractedFormula;
  box: Box;
  pageWidth: number;
  pageHeight: number;
  editing: boolean;
  value: string;
  onChange: (value: string) => void;
}> = ({ formula, box, pageWidth, pageHeight, editing, value, onChange }) => {
  const confidenceIsLow = typeof formula.confidence === 'number' &&
    (formula.confidence > 1 ? formula.confidence < 70 : formula.confidence < 0.7);
  const manuallyCorrected = value.trim() !== (formula.latex || '').trim();
  const uncertain = !value.trim() ||
    (!manuallyCorrected && Boolean(formula.uncertain || confidenceIsLow));
  return (
    <div
      style={{
        ...positionedStyle(clampBox(box, pageWidth, pageHeight), pageWidth, pageHeight),
        zIndex: 6,
      }}
      className={'flex min-h-[8px] min-w-[8px] items-center overflow-hidden ' +
        (uncertain ? 'border border-red-600' : '')}
      title={uncertain ? 'Formula needs verification' : undefined}
    >
      {editing ? (
        <FormulaMathField value={value} onChange={onChange} />
      ) : uncertain ? (
        <div className="h-full w-full border border-dashed border-red-600 bg-white/20" />
      ) : (
        <div className="w-full overflow-hidden text-[#111]">
          <KatexFormula latex={value} displayMode={formula.displayMode} />
        </div>
      )}
    </div>
  );
};

const PositionedTable: React.FC<{
  table: ExtractedTable;
  pageWidth: number;
  pageHeight: number;
  editing: boolean;
}> = ({ table, pageWidth, pageHeight, editing }) => {
  if (!table.bbox) return null;
  return (
    <div
      style={{
        ...positionedStyle(clampBox(table.bbox, pageWidth, pageHeight), pageWidth, pageHeight),
        zIndex: 3,
      }}
      className="overflow-hidden bg-white"
    >
      <table className="h-full w-full table-fixed border-collapse text-[8px] text-black">
        <tbody>
          {[[...table.headers], ...table.rows].map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td
                  key={String(rowIndex) + '-' + String(cellIndex)}
                  contentEditable={editing}
                  suppressContentEditableWarning
                  className="border border-black/70 px-0.5 py-0 align-top"
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

export const EditableDocumentCanvas: React.FC<{ page: ExtractedPageContent }> = ({ page }) => {
  const [editing, setEditing] = useState(false);
  const [editedWords, setEditedWords] = useState<Record<string, string>>({});
  const [editedFormulas, setEditedFormulas] = useState<Record<string, string>>({});
  const [uploadedAssets, setUploadedAssets] = useState<Record<string, string>>({});
  const uploadedAssetsRef = useRef<Record<string, string>>({});
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(0);

  useEffect(() => {
    const node = canvasRef.current;
    if (!node) return;
    const measure = () => setCanvasWidth(node.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    uploadedAssetsRef.current = uploadedAssets;
  }, [uploadedAssets]);

  useEffect(() => () => {
    Object.values(uploadedAssetsRef.current).forEach((url) => URL.revokeObjectURL(url));
  }, []);

  const pageWidth = Math.max(
    1,
    page.pageWidth || page.sourcePageWidth ||
      Math.max(794, ...(page.lineBoxes || []).map((line) => line.x1)),
  );
  const pageHeight = Math.max(
    1,
    page.pageHeight || page.sourcePageHeight ||
      Math.max(1123, ...(page.lineBoxes || []).map((line) => line.y1)),
  );
  const format = detectPageFormat(page, pageWidth, pageHeight);
  const a3 = format.startsWith('A3');
  const canvasScale = canvasWidth / pageWidth;

  const textWordBoxes = page.wordBoxes || [];
  const useWordBoxes = textWordBoxes.length > 0;
  const fallbackLines = useMemo(
    () => useWordBoxes ? [] : page.lineBoxes || [],
    [useWordBoxes, page.lineBoxes],
  );

  const formulas = useMemo(() => {
    const byId = new Map<string, ExtractedFormula>();
    for (const formula of page.formulas) {
      if (formula.bbox) byId.set(formula.id, formula);
    }
    for (const block of page.blocks || []) {
      if (block.kind === 'formula' && block.bbox && !byId.has(block.id)) {
        byId.set(block.id, {
          id: block.id,
          pageNumber: page.pageNumber,
          rawText: block.text || block.latex || '',
          latex: block.latex || block.text || '',
          displayMode: block.displayMode ?? true,
          uncertain: block.uncertain,
          confidence: block.uncertain ? 0 : undefined,
          bbox: block.bbox,
        });
      }
    }
    return Array.from(byId.values());
  }, [page.formulas, page.blocks, page.pageNumber]);

  const tables = useMemo(() => {
    const byId = new Map<string, ExtractedTable>();
    for (const table of page.tables) if (table.bbox) byId.set(table.id, table);
    for (const block of page.blocks || []) {
      if (block.kind === 'table' && block.table?.bbox) byId.set(block.table.id, block.table);
    }
    return Array.from(byId.values());
  }, [page.tables, page.blocks]);

  const assets = useMemo(() => {
    const byId = new Map<string, { id: string; box: Box; caption: string }>();
    for (const asset of page.diagrams) {
      if (asset.bbox) byId.set(asset.id, {
        id: asset.id,
        box: asset.bbox,
        caption: asset.caption || 'Image',
      });
    }
    for (const block of page.blocks || []) {
      if ((block.kind === 'logo' || block.kind === 'diagram') && block.bbox) {
        const id = block.diagram?.id || block.id;
        if (!byId.has(id)) byId.set(id, {
          id,
          box: block.bbox,
          caption: block.kind === 'logo' ? 'School logo' : 'Image / illustration',
        });
      }
    }
    return Array.from(byId.values());
  }, [page.diagrams, page.blocks]);

  const formulaBoxes = formulas.flatMap((formula) => formula.bbox ? [formula.bbox] : []);
  const tableBoxes = tables.flatMap((table) => table.bbox ? [table.bbox] : []);
  const rawWordTextBoxes: PositionedTextBox[] = useWordBoxes
    ? textWordBoxes
        .filter((word) => {
          const box = word.bbox || {
            x: word.x0, y: word.y0,
            width: word.x1 - word.x0, height: word.y1 - word.y0,
          };
          return !formulaBoxes.some((region) => overlapRatio(box, region) > 0.5) &&
            !tableBoxes.some((region) => overlapRatio(box, region) > 0.5);
        })
        .map((word, index) => ({
          key: 'word-' + index,
          text: word.text,
          box: word.bbox || {
            x: word.x0, y: word.y0,
            width: word.x1 - word.x0, height: word.y1 - word.y0,
          },
          confidence: word.confidence,
          bold: word.bold,
          italic: word.italic,
          pointSize: word.pointSize,
          uncertain: isTextUncertain(
            word.bbox || {
              x: word.x0, y: word.y0,
              width: word.x1 - word.x0, height: word.y1 - word.y0,
            },
            word.confidence,
            page.uncertainSpans,
          ),
        }))
    : [];

  const textBoxes: PositionedTextBox[] = useWordBoxes
    ? groupAdjacentUncertainWords(rawWordTextBoxes).map((word) => ({
        ...word,
        text: editedWords[word.key] ?? (word.uncertain ? '' : word.text),
      }))
    : fallbackLines
        .filter((line) =>
          !formulaBoxes.some((region) => overlapRatio(line.bbox, region) > 0.5) &&
          !tableBoxes.some((region) => overlapRatio(line.bbox, region) > 0.5),
        )
        .map((line, index) => ({
          key: 'line-' + index,
          text: editedWords['line-' + index] ?? line.text,
          box: line.bbox,
          confidence: line.confidence,
          uncertain: isTextUncertain(line.bbox, line.confidence, page.uncertainSpans),
        }));

  const standaloneUncertainties = (page.uncertainSpans || []).filter((span) => {
    if (!span.bbox) return false;
    const box = {
      x: span.bbox.x0, y: span.bbox.y0,
      width: Math.max(1, span.bbox.x1 - span.bbox.x0),
      height: Math.max(1, span.bbox.y1 - span.bbox.y0),
    };
    return !textBoxes.some((word) => overlapRatio(word.box, box) >= 0.35);
  });

  const uploadAsset = (id: string, file: File) => {
    const prior = uploadedAssetsRef.current[id];
    if (prior) URL.revokeObjectURL(prior);
    const url = URL.createObjectURL(file);
    setUploadedAssets((current) => ({ ...current, [id]: url }));
  };

  return (
    <div className="w-full space-y-3">
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => setEditing((value) => !value)}
          aria-pressed={editing}
          className="rounded-lg border border-[#1A1B20]/20 bg-white px-3 py-2 text-xs font-semibold text-[#1A1B20] hover:bg-[#F6F7F9]"
        >
          {editing ? 'Finish editing' : 'Edit document'}
        </button>
      </div>

      <div className="w-full overflow-x-auto pb-2">
        <div
          ref={canvasRef}
          data-page-format={format}
          className="relative mx-auto overflow-hidden border border-[#D6D6D6] bg-white text-black shadow-sm"
          style={{
            width: 'min(100%, ' + (a3 ? '1122px' : '794px') + ')',
            aspectRatio: String(pageWidth) + ' / ' + String(pageHeight),
            minWidth: 'min(100%, 320px)',
            fontFamily: 'Arial, Helvetica, sans-serif',
          }}
        >
          {(page.shapes || []).map((shape) => {
            const box = clampBox(shape.bbox, pageWidth, pageHeight);
            const borderWidth = Math.max(1, (shape.strokeWidth || 1) * canvasScale);
            return (
              <div
                key={shape.id}
                aria-hidden="true"
                style={{
                  ...positionedStyle(box, pageWidth, pageHeight),
                  zIndex: 1,
                  borderTop: shape.kind === 'hline' || shape.kind === 'double_rule'
                    ? borderWidth + 'px ' + (shape.dashed ? 'dashed' : 'solid') + ' ' + (shape.strokeColor || '#111')
                    : undefined,
                  borderLeft: shape.kind === 'vline'
                    ? borderWidth + 'px ' + (shape.dashed ? 'dashed' : 'solid') + ' ' + (shape.strokeColor || '#111')
                    : undefined,
                  border: shape.kind === 'rect'
                    ? borderWidth + 'px ' + (shape.dashed ? 'dashed' : 'solid') + ' ' + (shape.strokeColor || '#111')
                    : undefined,
                }}
              />
            );
          })}

          {assets.map((asset) => (
            <VisualPlaceholder
              key={asset.id}
              id={asset.id}
              box={asset.box}
              pageWidth={pageWidth}
              pageHeight={pageHeight}
              caption={asset.caption}
              uploadedUrl={uploadedAssets[asset.id]}
              onUpload={uploadAsset}
            />
          ))}

          {tables.map((table) => (
            <PositionedTable
              key={table.id}
              table={table}
              pageWidth={pageWidth}
              pageHeight={pageHeight}
              editing={editing}
            />
          ))}

          {textBoxes.map((word) => (
            <PageText
              key={word.key}
              text={word.text}
              box={word.box}
              pageWidth={pageWidth}
              pageHeight={pageHeight}
              canvasScale={canvasScale}
              editing={editing}
              uncertain={word.uncertain}
              bold={word.bold}
              italic={word.italic}
              pointSize={word.pointSize}
              onTextChange={(value) => setEditedWords((current) => ({ ...current, [word.key]: value }))}
            />
          ))}

          {standaloneUncertainties.map((span, index) => {
            const box = {
              x: span.bbox!.x0,
              y: span.bbox!.y0,
              width: Math.max(1, span.bbox!.x1 - span.bbox!.x0),
              height: Math.max(1, span.bbox!.y1 - span.bbox!.y0),
            };
            return (
              <PageText
                key={'uncertain-' + index}
                text={editedWords['uncertain-' + index] ?? ''}
                box={box}
                pageWidth={pageWidth}
                pageHeight={pageHeight}
                canvasScale={canvasScale}
                editing={editing}
                uncertain
                onTextChange={(value) => setEditedWords((current) => ({ ...current, ['uncertain-' + index]: value }))}
              />
            );
          })}

          {formulas.map((formula) => {
            const value = editedFormulas[formula.id] ?? formula.latex;
            if (!formula.bbox) return null;
            return (
              <FormulaRegion
                key={formula.id}
                formula={formula}
                box={formula.bbox}
                pageWidth={pageWidth}
                pageHeight={pageHeight}
                editing={editing}
                value={value}
                onChange={(next) => setEditedFormulas((current) => ({ ...current, [formula.id]: next }))}
              />
            );
          })}

          {!useWordBoxes && fallbackLines.length === 0 && (page.blocks || []).some((block) => block.text && block.bbox) &&
            (page.blocks || []).filter((block) => Boolean(block.text && block.bbox)).map((block: ReconstructedBlock) => {
              const key = 'block-' + block.id;
              return (
                <PageText
                  key={key}
                  text={editedWords[key] ?? block.text ?? ''}
                  box={block.bbox!}
                  pageWidth={pageWidth}
                  pageHeight={pageHeight}
                  canvasScale={canvasScale}
                  editing={editing}
                  uncertain={Boolean(block.uncertain)}
                  onTextChange={(value) => setEditedWords((current) => ({ ...current, [key]: value }))}
                />
              );
            })}

          {!useWordBoxes && fallbackLines.length === 0 && !(page.blocks || []).some((block) => block.text && block.bbox) && (
            <pre
              contentEditable={editing}
              suppressContentEditableWarning
              spellCheck={false}
              className="absolute inset-0 m-0 overflow-hidden whitespace-pre bg-transparent p-[5%] text-[11px] leading-[1.45] text-black outline-none"
            >
              {page.text}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};
