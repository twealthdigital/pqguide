import React, { useMemo, useState } from 'react';
import type { ExtractedPageContent, ReconstructedBlock } from '../../core/types';
import { KatexFormula } from './AcademicContentRenderer';

/**
 * Editable reconstruction on a real portrait document canvas.
 * OCR coordinates are mapped back into page space so columns, headers,
 * tables and question positions stay aligned instead of flowing across
 * the available browser width.
 */
export const EditableDocumentCanvas: React.FC<{ page: ExtractedPageContent }> = ({ page }) => {
  const [editing, setEditing] = useState(false);
  const blocks = useMemo(
    () => [...(page.blocks || [])].sort((a, b) => (a.readingOrder ?? 0) - (b.readingOrder ?? 0)),
    [page.blocks],
  );

  const pageWidth = Math.max(1, page.pageWidth || page.sourcePageWidth || 794);
  const pageHeight = Math.max(1, page.pageHeight || page.sourcePageHeight || Math.round(pageWidth * 1.4142));
  const hasPositionedBlocks = blocks.some(block => Boolean(block.bbox));
  const scale = 794 / pageWidth;

  const positionStyle = (block: ReconstructedBlock): React.CSSProperties => {
    const box = block.bbox;
    if (!box) return {};
    return {
      position: 'absolute',
      left: `${(box.x / pageWidth) * 100}%`,
      top: `${(box.y / pageHeight) * 100}%`,
      width: `${Math.min(100, (box.width / pageWidth) * 100)}%`,
      minHeight: `${(box.height / pageHeight) * 100}%`,
      margin: 0,
      fontSize: block.fontSizeEstimate ? Math.max(6, Math.min(24, block.fontSizeEstimate * scale)) : undefined,
    };
  };

  const renderBlock = (block: ReconstructedBlock) => {
    const positioned = Boolean(block.bbox);
    const style: React.CSSProperties = {
      ...(positioned ? positionStyle(block) : {}),
      textAlign: block.alignment || 'left',
      lineHeight: block.lineSpacingPx
        ? Math.max(1.3, Math.min(1.65, block.lineSpacingPx / Math.max(10, block.fontSizeEstimate || 12) * 1.18))
        : 1.4,
      paddingTop: '2px',
      paddingBottom: '3px',
      maxWidth: '100%',
      minWidth: 0,
      fontSize: !positioned && block.fontSizeEstimate ? Math.max(8, Math.min(24, block.fontSizeEstimate * scale)) : undefined,
      fontWeight: block.bold || block.kind === 'heading' ? 700 : 400,
      fontStyle: block.italic ? 'italic' : 'normal',
      textDecoration: block.underline ? 'underline' : 'none',
      color: block.textColor || '#171717',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
    };
    const commonClass = positioned ? 'absolute' : 'relative';

    if (block.kind === 'formula') {
      const latex = block.latex || block.text || '';
      return <div key={block.id} className={`${commonClass} max-w-full overflow-hidden text-center text-black`} style={style}>
        {latex ? <KatexFormula latex={latex} displayMode={block.displayMode !== false} /> : null}
      </div>;
    }
    if (block.kind === 'diagram' || block.kind === 'logo') {
      const asset = block.diagram;
      const src = asset?.dataUrl || asset?.originalCropDataUrl || block.originalCropDataUrl;
      return src ? <figure key={block.id} className={`${commonClass} m-0 flex justify-center`} style={style}>
        <img src={src} alt={asset?.caption || block.label || 'Document illustration'} className="h-full max-h-full max-w-full object-contain" />
      </figure> : block.text ? <p key={block.id} className={commonClass} style={style}>{block.text}</p> : null;
    }
    if (block.kind === 'table' && block.table) {
      const table = block.table;
      return <div key={block.id} className={`${commonClass} max-w-full overflow-hidden`} style={style}>
        <table className="h-full w-full max-w-full table-fixed border-collapse text-[0.78em] leading-relaxed text-black">
          <tbody>
            {[[...(table.headers || [])], ...(table.rows || [])].map((row, ri) => <tr key={ri}>
              {row.map((cell, ci) => <td key={ci} contentEditable={editing} suppressContentEditableWarning
                className="border border-neutral-700 px-1 py-0.5 align-top">{cell}</td>)}
            </tr>)}
          </tbody>
        </table>
      </div>;
    }

    const text = block.text || block.label || '';
    if (!text.trim()) return null;
    const Tag = block.kind === 'heading' ? (block.headingLevel === 1 ? 'h1' : block.headingLevel === 3 ? 'h3' : 'h2') : 'p';
    return <Tag key={block.id} contentEditable={editing} suppressContentEditableWarning
      spellCheck={false} style={style} className={`${commonClass} ${positioned ? '' : 'my-1'}`}>
      {block.spans?.length ? block.spans.map((span, index) => <span key={index}
        style={{ fontWeight: span.bold ? 700 : undefined, fontStyle: span.italic ? 'italic' : undefined, textDecoration: span.underline ? 'underline' : undefined }}>{span.text}</span>) : text}
    </Tag>;
  };

  const fallbackContent = !blocks.length ? (
    <div contentEditable={editing} suppressContentEditableWarning spellCheck={false}
      className="whitespace-pre-wrap break-words text-[10px] leading-[1.3]">
      {page.text || ''}
    </div>
  ) : null;

  return <section className="w-full min-w-0">
    <div className="mb-3 flex justify-end">
      <button type="button" onClick={() => setEditing(value => !value)} aria-pressed={editing}
        className="rounded-lg border border-neutral-300 bg-white px-3 py-2 text-xs font-semibold text-neutral-800 hover:bg-neutral-50">
        {editing ? 'Finish editing' : 'Edit document'}
      </button>
    </div>
    <div className="mx-auto w-full max-w-[794px]">
      <article
        className="relative w-full overflow-hidden bg-white text-neutral-900 shadow-sm ring-1 ring-neutral-200"
        style={{ aspectRatio: `${pageWidth} / ${pageHeight}`, fontFamily: 'Arial, Helvetica, sans-serif' }}
      >
        {blocks.length ? (
          hasPositionedBlocks ? blocks.map(renderBlock) : (
            <div className="absolute inset-[5%]">
              <div className={page.columnCount && page.columnCount > 1 ? 'grid h-full grid-cols-2 gap-[5%]' : 'block'}>
                {blocks.map(block => <div key={block.id} className="min-w-0">{renderBlock(block)}</div>)}
              </div>
            </div>
          )
        ) : fallbackContent}
        {!blocks.length && page.diagrams?.filter(asset => asset.dataUrl || asset.originalCropDataUrl).map(asset => (
          <figure key={asset.id} className="my-3 flex justify-center">
            <img src={asset.dataUrl || asset.originalCropDataUrl} alt={asset.caption || 'Document illustration'} className="max-h-[35%] max-w-full object-contain" />
          </figure>
        ))}
      </article>
    </div>
  </section>;
};
