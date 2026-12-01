import React, { useMemo, useState } from 'react';
import type { ExtractedPageContent, ReconstructedBlock } from '../../core/types';
import { KatexFormula } from './AcademicContentRenderer';

/**
 * Reconstructed, editable document page. This is deliberately a clean document
 * surface: no OCR confidence markers, red placeholders, bounding-box overlays,
 * or source-image background. Only detected visual assets are inserted as images.
 */
export const EditableDocumentCanvas: React.FC<{ page: ExtractedPageContent }> = ({ page }) => {
  const [editing, setEditing] = useState(false);
  const blocks = useMemo(
    () => [...(page.blocks || [])].sort((a, b) => (a.readingOrder ?? 0) - (b.readingOrder ?? 0)),
    [page.blocks],
  );
  const hasStructuredBlocks = blocks.length > 0;

  const renderBlock = (block: ReconstructedBlock) => {
    const style: React.CSSProperties = {
      textAlign: block.alignment || 'left',
      marginTop: block.paragraphSpacingPx ? Math.min(32, block.paragraphSpacingPx) : 0,
      marginLeft: block.indentPx ? Math.min(80, block.indentPx) : undefined,
      lineHeight: block.lineSpacingPx ? Math.max(1.15, Math.min(2.2, block.lineSpacingPx / Math.max(12, block.fontSizeEstimate || 14))) : 1.45,
      fontSize: block.fontSizeEstimate ? Math.max(10, Math.min(30, block.fontSizeEstimate)) : undefined,
      fontWeight: block.bold || block.kind === 'heading' ? 700 : 400,
      fontStyle: block.italic ? 'italic' : 'normal',
      textDecoration: block.underline ? 'underline' : 'none',
      color: block.textColor || '#171717',
      whiteSpace: 'pre-wrap',
    };

    if (block.kind === 'formula') {
      const latex = block.latex || block.text || '';
      return <div key={block.id} className="my-3 w-full max-w-full overflow-x-hidden text-center text-black" style={style}>
        {latex ? <KatexFormula latex={latex} displayMode={block.displayMode !== false} /> : null}
      </div>;
    }
    if (block.kind === 'diagram' || block.kind === 'logo') {
      const asset = block.diagram;
      const src = asset?.dataUrl || asset?.originalCropDataUrl || block.originalCropDataUrl;
      return src ? <figure key={block.id} className="my-3 flex justify-center">
        <img src={src} alt={asset?.caption || block.label || 'Document illustration'} className="max-h-[520px] max-w-full object-contain" />
        {asset?.caption ? <figcaption className="mt-1 text-center text-xs text-neutral-600">{asset.caption}</figcaption> : null}
      </figure> : block.text ? <p key={block.id} style={style}>{block.text}</p> : null;
    }
    if (block.kind === 'table' && block.table) {
      const table = block.table;
      return <div key={block.id} className="my-3 w-full max-w-full overflow-x-hidden">
        <table className="w-full table-fixed border-collapse text-sm text-black">
          <tbody>
            {[[...(table.headers || [])], ...(table.rows || [])].map((row, ri) => <tr key={ri}>
              {row.map((cell, ci) => <td key={ci} contentEditable={editing} suppressContentEditableWarning
                className="border border-neutral-700 px-2 py-1 align-top">{cell}</td>)}
            </tr>)}
          </tbody>
        </table>
      </div>;
    }

    const text = block.text || block.label || '';
    if (!text.trim()) return null;
    const Tag = block.kind === 'heading' ? (block.headingLevel === 1 ? 'h1' : block.headingLevel === 3 ? 'h3' : 'h2') : 'p';
    return <Tag key={block.id} contentEditable={editing} suppressContentEditableWarning
      spellCheck={false} style={style} className={block.kind === 'heading' ? 'my-2' : 'my-1'}>
      {block.spans?.length ? block.spans.map((span, index) => <span key={index}
        style={{ fontWeight: span.bold ? 700 : undefined, fontStyle: span.italic ? 'italic' : undefined, textDecoration: span.underline ? 'underline' : undefined }}>{span.text}</span>) : text}
    </Tag>;
  };

  return <section className="w-full">
    <div className="mb-3 flex justify-end">
      <button type="button" onClick={() => setEditing(value => !value)} aria-pressed={editing}
        className="rounded-lg border border-neutral-300 bg-white px-3 py-2 text-xs font-semibold text-neutral-800 hover:bg-neutral-50">
        {editing ? 'Finish editing' : 'Edit document'}
      </button>
    </div>
    <article className="mx-0 min-h-[800px] w-full max-w-none bg-white px-[4%] py-[4%] text-neutral-900 shadow-sm ring-1 ring-neutral-200"
      style={{ fontFamily: 'Arial, Helvetica, sans-serif' }}>
      {hasStructuredBlocks ? blocks.map(renderBlock) : (
        <div contentEditable={editing} suppressContentEditableWarning spellCheck={false}
          className="whitespace-pre-wrap break-words text-[13px] leading-[1.55]">
          {page.text || ''}
        </div>
      )}
      {!hasStructuredBlocks && page.diagrams?.filter(asset => asset.dataUrl || asset.originalCropDataUrl).map(asset => (
        <figure key={asset.id} className="my-3 flex justify-center">
          <img src={asset.dataUrl || asset.originalCropDataUrl} alt={asset.caption || 'Document illustration'} className="max-h-[520px] max-w-full object-contain" />
        </figure>
      ))}
      {!hasStructuredBlocks && page.tables?.map(table => (
        <div key={table.id} className="my-4 overflow-x-auto">
          <table className="w-full border-collapse text-sm text-black">
            <tbody>
              {[[...(table.headers || [])], ...(table.rows || [])].map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci} contentEditable={editing} suppressContentEditableWarning
                      className="border border-neutral-700 px-2 py-1 align-top">{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {!hasStructuredBlocks && page.formulas?.map(formula => (
        <div key={formula.id} className="my-3 w-full max-w-full overflow-x-hidden text-center">
          {formula.latex ? <KatexFormula latex={formula.latex} displayMode={formula.displayMode} /> : formula.rawText}
        </div>
      ))}
    </article>
  </section>;
};
