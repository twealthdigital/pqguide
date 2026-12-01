import React, { useMemo, useState } from 'react';
import type { ExtractedPageContent, ReconstructedBlock } from '../../core/types';
import { KatexFormula } from './AcademicContentRenderer';

/**
 * Re-types recognized content as a single-column document.
 * Source coordinates are intentionally not used for positioning: each OCR
 * line occupies its own normal-flow row, preventing collisions and scrollbars.
 */
export const EditableDocumentCanvas: React.FC<{ page: ExtractedPageContent }> = ({ page }) => {
  const [editing, setEditing] = useState(false);
  const blocks = useMemo(
    () => [...(page.blocks || [])].sort((a, b) => (a.readingOrder ?? 0) - (b.readingOrder ?? 0)),
    [page.blocks],
  );

  const renderBlock = (block: ReconstructedBlock) => {
    const baseStyle: React.CSSProperties = {
      textAlign: block.alignment || 'left',
      lineHeight: 1.65,
      margin: '0 0 0.8em',
      padding: '0.08em 0',
      fontSize: block.fontSizeEstimate
        ? `clamp(9px, ${Math.max(8, Math.min(16, block.fontSizeEstimate * 0.72))}px, 16px)`
        : undefined,
      fontWeight: block.bold || block.kind === 'heading' ? 700 : 400,
      fontStyle: block.italic ? 'italic' : 'normal',
      textDecoration: block.underline ? 'underline' : 'none',
      color: block.textColor || '#171717',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'anywhere',
      wordBreak: 'normal',
      maxWidth: '100%',
      minWidth: 0,
    };

    if (block.kind === 'formula') {
      const latex = block.latex || block.text || '';
      return <div key={block.id} className="my-3 w-full min-w-0 overflow-hidden text-center text-black"
        style={{ ...baseStyle, textAlign: 'center' }}>
        {latex ? <KatexFormula latex={latex} displayMode={block.displayMode !== false} /> : null}
      </div>;
    }

    if (block.kind === 'diagram' || block.kind === 'logo') {
      const asset = block.diagram;
      const src = asset?.dataUrl || asset?.originalCropDataUrl || block.originalCropDataUrl;
      return src ? <figure key={block.id} className="my-4 flex w-full justify-center">
        <img src={src} alt={asset?.caption || block.label || 'Document illustration'}
          className="h-auto max-h-56 max-w-full object-contain" />
      </figure> : block.text ? <p key={block.id} style={baseStyle}>{block.text}</p> : null;
    }

    if (block.kind === 'table' && block.table) {
      const table = block.table;
      const rows = [...(table.headers?.length ? [table.headers] : []), ...(table.rows || [])];
      return <div key={block.id} className="my-3 w-full min-w-0 max-w-full overflow-hidden">
        <table className="w-full max-w-full table-fixed border-collapse text-[11px] leading-relaxed text-black">
          <tbody>{rows.map((row, ri) => <tr key={ri}>
            {row.map((cell, ci) => <td key={ci} contentEditable={editing} suppressContentEditableWarning
              className="border border-neutral-500 px-2 py-1 align-top whitespace-normal break-words">{cell}</td>)}
          </tr>)}</tbody>
        </table>
      </div>;
    }

    const text = block.text || block.label || '';
    if (!text.trim()) return null;
    const Tag = block.kind === 'heading'
      ? (block.headingLevel === 1 ? 'h1' : block.headingLevel === 3 ? 'h3' : 'h2')
      : 'p';

    return <Tag key={block.id} contentEditable={editing} suppressContentEditableWarning
      spellCheck={false} style={baseStyle}
      className={block.kind === 'heading' ? 'my-3 w-full break-words font-semibold' : 'w-full break-words'}>
      {block.spans?.length
        ? block.spans.map((span, index) => <span key={index}
          style={{ fontWeight: span.bold ? 700 : undefined, fontStyle: span.italic ? 'italic' : undefined,
            textDecoration: span.underline ? 'underline' : undefined }}>{span.text}</span>)
        : text}
    </Tag>;
  };

  return <section className="w-full min-w-0">
    <div className="mb-3 flex justify-end">
      <button type="button" onClick={() => setEditing(value => !value)} aria-pressed={editing}
        className="rounded-lg border border-neutral-300 bg-white px-3 py-2 text-xs font-semibold text-neutral-800 hover:bg-neutral-50">
        {editing ? 'Finish editing' : 'Edit document'}
      </button>
    </div>
    <div className="mx-auto w-full max-w-[794px]">
      <article className="mx-auto min-h-[1123px] w-full bg-white px-[8%] py-[7%] text-neutral-900 shadow-sm ring-1 ring-neutral-200"
        style={{ fontFamily: 'Arial, Helvetica, sans-serif', fontSize: 12 }}>
        {blocks.length ? (
          <div className="flex w-full min-w-0 flex-col items-stretch">
            {blocks.map(renderBlock)}
          </div>
        ) : (
          <div contentEditable={editing} suppressContentEditableWarning spellCheck={false}
            className="w-full whitespace-pre-wrap break-words text-[12px] leading-[1.7]">
            {page.text || ''}
          </div>
        )}
        {!blocks.length && page.diagrams?.filter(asset => asset.dataUrl || asset.originalCropDataUrl).map(asset => (
          <figure key={asset.id} className="my-4 flex justify-center">
            <img src={asset.dataUrl || asset.originalCropDataUrl} alt={asset.caption || 'Document illustration'}
              className="h-auto max-h-56 max-w-full object-contain" />
          </figure>
        ))}
      </article>
    </div>
  </section>;
};
