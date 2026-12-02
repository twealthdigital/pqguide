import React, { useMemo, useState } from 'react';
import type { ExtractedPageContent, MergedTableCellSpan, ReconstructedBlock } from '../../core/types';
import { KatexFormula, RichInlineText, RichSpanText } from './AcademicContentRenderer';
import { planPageFlow, type FlowBand, type FlowItem, type FlowRow } from '../../services/intelligence/pageFlowLayout';

/**
 * Editable reconstruction of a scanned page.
 *
 * OCR coordinates are used to decide WHERE things go (header, full-width table,
 * left / right column, side-by-side items, indents, vertical gaps) but nothing is
 * absolutely positioned. Every block takes its own space in normal document flow,
 * so text can never be drawn on top of other text, tables or formulas.
 */
export const EditableDocumentCanvas: React.FC<{ page: ExtractedPageContent }> = ({ page }) => {
  const [editing, setEditing] = useState(false);
  const plan = useMemo(() => planPageFlow(page), [page]);

  const { pageWidth, pageHeight } = plan;
  const scale = 794 / pageWidth;
  const contentW = Math.max(1, plan.contentX1 - plan.contentX0);

  const padLeft = Math.min(10, Math.max(3, (plan.contentX0 / pageWidth) * 100));
  const padRight = Math.min(10, Math.max(3, ((pageWidth - plan.contentX1) / pageWidth) * 100));
  const padTop = Math.min(8, Math.max(3, ((plan.bands[0]?.y0 ?? 0) / pageHeight) * 100));

  const fontFor = (block: ReconstructedBlock, heightPx?: number): number => {
    const fallbackByHierarchy =
      block.kind === 'heading'
        ? block.headingLevel === 1
          ? 20
          : block.headingLevel === 3
            ? 14.5
            : 16.5
        : block.kind === 'subheading'
          ? block.headingLevel === 2
            ? 15
            : 13.5
          : block.kind === 'header' || block.kind === 'footer' || block.kind === 'page_number'
            ? 10.5
            : 12.5;
    const estimate = block.fontSizeEstimate ? block.fontSizeEstimate * scale : fallbackByHierarchy;
    const max = block.kind === 'heading' ? 28 : block.kind === 'subheading' ? 22 : 18;
    let size = Math.max(10, Math.min(max, estimate));
    // A single line can never be taller than its own box.
    if (heightPx && block.kind !== 'heading' && block.kind !== 'subheading' && (block.text || '').length < 60 && size > heightPx * 0.9) {
      size = Math.max(10, heightPx * 0.9);
    }
    return size;
  };

  const formatBlockLabel = (block: ReconstructedBlock): string => {
    const raw = block.label?.trim();
    if (!raw) return '';
    if (block.kind === 'question' && /^\d+$/.test(raw)) return `${raw}.`;
    return raw;
  };

  const renderContent = (block: ReconstructedBlock, item: FlowItem, align: 'left' | 'center' | 'right') => {
    const heightPx = item.height * scale;
    const computedFont = fontFor(block, heightPx);
    const computedLineHeight =
      block.lineSpacingPx && block.lineSpacingPx > 0 && computedFont > 0
        ? Math.max(1.15, Math.min(1.85, (block.lineSpacingPx * scale) / computedFont))
        : 1.4;
    const textStyle: React.CSSProperties = {
      margin: 0,
      padding: '1px 0',
      textAlign: align,
      fontSize: computedFont,
      lineHeight: computedLineHeight,
      fontWeight: block.bold || block.kind === 'heading' || block.kind === 'subheading' ? 700 : 400,
      fontStyle: block.italic ? 'italic' : 'normal',
      textDecoration: block.underline ? 'underline' : 'none',
      textTransform: 'none',
      color: block.textColor || '#171717',
      whiteSpace: 'pre-wrap',
      overflowWrap: 'break-word',
      wordBreak: 'normal',
      minWidth: 0,
    };

    if (block.kind === 'rule') {
      return (
        <hr
          aria-hidden="true"
          className="my-1 w-full border-0"
          style={{
            borderTop: block.underline ? '3px double #262626' : '1px solid #262626',
          }}
        />
      );
    }

    if (block.kind === 'formula') {
      const latex = block.latex || block.text || '';
      return latex ? (
        <div style={{ ...textStyle, overflowX: 'auto', overflowY: 'hidden' }} className="text-black">
          <KatexFormula latex={latex} displayMode={block.displayMode !== false && item.width > contentW * 0.3} />
        </div>
      ) : null;
    }

    if (block.kind === 'diagram' || block.kind === 'logo') {
      const asset = block.diagram;
      const src = asset?.dataUrl || asset?.originalCropDataUrl || block.originalCropDataUrl;
      const caption = asset?.caption?.trim();
      const showCaption =
        block.kind !== 'logo' &&
        Boolean(caption) &&
        caption !== 'Diagram' &&
        caption !== 'Logo';
      if (src) {
        return (
          <figure className="m-0 flex flex-col items-center">
            <div className="flex w-full justify-center" style={{ height: Math.max(24, heightPx), maxHeight: 520 }}>
              <img
                src={src}
                alt={caption || block.label || 'Document illustration'}
                className="h-full max-w-full object-contain"
              />
            </div>
            {showCaption && (
              <figcaption className="mt-1 text-center text-[11px] leading-snug text-neutral-700">
                {caption}
              </figcaption>
            )}
          </figure>
        );
      }
      return block.text ? <p style={textStyle}>{block.text}</p> : null;
    }

    if (block.kind === 'table' && block.table) {
      const table = block.table;
      const showHeader =
        table.columnHeaderCount !== 0 &&
        Boolean(table.headers?.length) &&
        table.headers.some((h) => h.trim().length > 0);
      const cellBorderCls =
        table.borderStyle === 'borderless'
          ? 'border border-transparent px-2 py-1 align-top'
          : 'border border-neutral-700 px-1.5 py-1 align-top';

      // Precompute merged-cell map (0 = header row, 1..N = body rows)
      const spanAt = new Map<string, MergedTableCellSpan>();
      const coveredSlots = new Set<string>();
      for (const span of table.mergedCells ?? []) {
        const rSpan = Math.max(1, span.rowSpan);
        const cSpan = Math.max(1, span.colSpan);
        if (rSpan === 1 && cSpan === 1) continue;
        spanAt.set(`${span.row},${span.col}`, { ...span, rowSpan: rSpan, colSpan: cSpan });
        for (let dr = 0; dr < rSpan; dr += 1) {
          for (let dc = 0; dc < cSpan; dc += 1) {
            if (dr === 0 && dc === 0) continue;
            coveredSlots.add(`${span.row + dr},${span.col + dc}`);
          }
        }
      }

      const bodyRowOffset = showHeader ? 1 : 0;
      const alignCss = (ci: number): 'left' | 'center' | 'right' =>
        table.columnAlignments?.[ci] === 'center'
          ? 'center'
          : table.columnAlignments?.[ci] === 'right'
            ? 'right'
            : 'left';

      return (
        <div className="w-full min-w-0">
          {table.caption && (
            <div className="mb-1 text-[11px] font-bold text-neutral-900">{table.caption}</div>
          )}
          <table
            className={`w-full border-collapse text-black ${
              table.borderStyle === 'borderless' ? '' : 'border border-neutral-700'
            }`}
            style={{ fontSize: Math.max(10, Math.min(13, fontFor(block) * 0.92)), tableLayout: 'auto' }}
          >
            {showHeader && (
              <thead>
                <tr className={table.borderStyle === 'borderless' ? 'border-b border-neutral-400' : 'bg-neutral-100'}>
                  {table.headers.map((h, ci) => {
                    if (coveredSlots.has(`0,${ci}`)) return null;
                    const span = spanAt.get(`0,${ci}`);
                    return (
                      <th
                        key={ci}
                        colSpan={span?.colSpan}
                        rowSpan={span?.rowSpan}
                        contentEditable={editing}
                        suppressContentEditableWarning
                        className={`${cellBorderCls} font-bold`}
                        style={{ overflowWrap: 'break-word', whiteSpace: 'pre-wrap', textAlign: alignCss(ci) }}
                      >
                        {editing ? h : h ? <RichInlineText text={h} className="inline text-inherit" /> : ''}
                      </th>
                    );
                  })}
                </tr>
              </thead>
            )}
            <tbody>
              {(table.rows || []).map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => {
                    const slotRow = ri + bodyRowOffset;
                    if (coveredSlots.has(`${slotRow},${ci}`)) return null;
                    const span = spanAt.get(`${slotRow},${ci}`);
                    return (
                      <td
                        key={ci}
                        colSpan={span?.colSpan}
                        rowSpan={span?.rowSpan}
                        contentEditable={editing}
                        suppressContentEditableWarning
                        className={cellBorderCls}
                        style={{ overflowWrap: 'break-word', whiteSpace: 'pre-wrap', textAlign: alignCss(ci) }}
                      >
                        {editing ? (
                          cell
                        ) : cell ? (
                          <RichInlineText text={cell} className="inline text-inherit" />
                        ) : (
                          ''
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    const formattedLabel = formatBlockLabel(block);
    const bodyText = block.text || '';
    const trimmedBody = bodyText.trimStart();
    const rawLabelTrim = block.label?.trim() || '';
    const alreadyPrefixed = Boolean(
      formattedLabel &&
        bodyText &&
        (trimmedBody.startsWith(formattedLabel) || (rawLabelTrim && trimmedBody.startsWith(rawLabelTrim)))
    );
    const showLabelInline = Boolean(formattedLabel) && !alreadyPrefixed;
    const displayText = bodyText || formattedLabel;
    if (!displayText.trim()) return null;

    if (editing) {
      const editText = showLabelInline && bodyText ? `${formattedLabel} ${bodyText}` : displayText;
      const Tag = block.kind === 'heading' ? (block.headingLevel === 1 ? 'h1' : block.headingLevel === 3 ? 'h3' : 'h2') : 'p';
      return (
        <Tag contentEditable suppressContentEditableWarning spellCheck={false} style={textStyle}>
          {block.spans?.length && !showLabelInline
            ? block.spans.map((span, index) => (
                <span
                  key={index}
                  style={{
                    fontWeight: span.bold ? 700 : undefined,
                    fontStyle: span.italic ? 'italic' : undefined,
                    textDecoration: span.underline ? 'underline' : undefined,
                  }}
                >
                  {span.text}
                </span>
              ))
            : editText}
        </Tag>
      );
    }

    const HeadingOrDiv =
      block.kind === 'heading'
        ? block.headingLevel === 1
          ? 'h1'
          : block.headingLevel === 3
            ? 'h3'
            : 'h2'
        : 'div';

    return (
      <HeadingOrDiv style={textStyle}>
        {showLabelInline && (
          <span
            style={{
              fontWeight: block.kind === 'question' ? 700 : 600,
              marginRight: bodyText ? '0.35em' : undefined,
            }}
          >
            {formattedLabel}
          </span>
        )}
        {bodyText ? (
          block.spans?.length ? (
            <RichSpanText
              text={bodyText}
              spans={block.spans}
              bold={block.bold}
              italic={block.italic}
              underline={block.underline}
              textColor={block.textColor}
              className="inline"
            />
          ) : (
            <RichInlineText text={bodyText} className="inline text-inherit" />
          )
        ) : null}
      </HeadingOrDiv>
    );
  };

  /** Horizontal placement of a single item inside its container span. */
  const renderItem = (item: FlowItem, span: { x0: number; x1: number }, solo: boolean) => {
    const { block } = item;
    const spanW = Math.max(1, span.x1 - span.x0);
    const frac = Math.min(1, item.width / spanW);
    const leftFrac = Math.min(0.4, Math.max(0, (item.x - span.x0) / spanW));
    const centreOffset = Math.abs((item.x + item.width / 2) - (span.x0 + span.x1) / 2) / spanW;
    const centred = block.alignment === 'center' || (frac < 0.85 && centreOffset < 0.04 && block.alignment !== 'left');
    const align: 'left' | 'center' | 'right' = centred ? 'center' : block.alignment === 'right' ? 'right' : 'left';
    const wide = block.kind === 'table' || block.kind === 'diagram' || block.kind === 'logo' || block.kind === 'rule';

    const style: React.CSSProperties = { minWidth: 0 };
    if (solo) {
      if (block.kind === 'rule') {
        const indent = leftFrac > 0.02 ? leftFrac : 0;
        style.marginLeft = `${indent * 100}%`;
        style.width = `${Math.min(100 - indent * 100, frac * 100)}%`;
      } else if (centred) {
        style.width = `${Math.min(100, (wide ? frac : Math.max(frac, 0.3)) * 100 + 2)}%`;
        style.marginLeft = 'auto';
        style.marginRight = 'auto';
      } else if (align === 'right') {
        style.width = `${Math.min(100, frac * 100 + 4)}%`;
        style.marginLeft = 'auto';
      } else {
        const levelIndent =
          leftFrac <= 0.02 && block.indentLevel && block.indentLevel > 0
            ? Math.min(0.16, block.indentLevel * 0.035)
            : 0;
        const indent = leftFrac > 0.02 ? leftFrac : levelIndent;
        style.marginLeft = `${indent * 100}%`;
        style.width = wide ? `${Math.min(100 - indent * 100, frac * 100 + 1)}%` : `${100 - indent * 100}%`;
        if (!wide && frac < 0.9) style.maxWidth = `${Math.min(100 - indent * 100, frac * 100 * 1.15 + 3)}%`;
      }
    }
    return <div key={block.id} style={style}>{renderContent(block, item, align)}</div>;
  };

  const rowMargin = (row: FlowRow, first: boolean) =>
    first ? 0 : Math.max(3, Math.min(34, row.gapBefore * scale));

  const renderRow = (row: FlowRow, span: { x0: number; x1: number }, index: number) => {
    const marginTop = rowMargin(row, index === 0);
    if (row.items.length === 1) {
      return <div key={row.items[0].block.id} style={{ marginTop }}>{renderItem(row.items[0], span, true)}</div>;
    }
    const spanW = Math.max(1, span.x1 - span.x0);
    const lead = Math.min(0.4, Math.max(0, (row.x0 - span.x0) / spanW));
    return <div key={row.items.map(i => i.block.id).join('|')} className="flex items-start"
      style={{ marginTop, paddingLeft: `${lead * 100}%`, columnGap: '2%' }}>
      {row.items.map(item => <div key={item.block.id} style={{ flex: `${Math.max(1, item.width)} 1 0`, minWidth: 0 }}>
        {renderItem(item, { x0: item.x, x1: item.x + item.width }, false)}
      </div>)}
    </div>;
  };

  const renderBand = (band: FlowBand, index: number) => {
    const marginTop = index === 0 ? 0 : Math.max(6, Math.min(40, band.gapBefore * scale));
    if (band.kind === 'letterhead' && band.letterheadLogo) {
      const logo = band.letterheadLogo;
      const totalW = Math.max(1, band.contentX1 - band.contentX0);
      const logoPct = Math.max(10, Math.min(32, (logo.width / totalW) * 100));
      const side = band.letterheadSide === 'right' ? 'right' : 'left';
      const headingSpan =
        side === 'left'
          ? { x0: Math.min(band.contentX1 - 1, logo.x + logo.width), x1: band.contentX1 }
          : { x0: band.contentX0, x1: Math.max(band.contentX0 + 1, logo.x) };
      const rows = band.letterheadRows ?? band.rows;
      const logoNode = (
        <div key={logo.block.id} className="min-w-0 flex items-center justify-center">
          {renderContent(logo.block, logo, side)}
        </div>
      );
      const headingNode = (
        <div key="lh-headings" className="min-w-0">
          {rows.map((row, ri) => renderRow(row, headingSpan, ri))}
        </div>
      );
      return (
        <div
          key={`band-${index}`}
          className="grid items-center"
          style={{
            marginTop,
            gridTemplateColumns:
              side === 'right'
                ? `minmax(0, 1fr) ${logoPct.toFixed(1)}%`
                : `${logoPct.toFixed(1)}% minmax(0, 1fr)`,
            columnGap: '2.5%',
          }}
        >
          {side === 'right' ? [headingNode, logoNode] : [logoNode, headingNode]}
        </div>
      );
    }
    if (band.kind === 'full') {
      const span = { x0: band.contentX0, x1: band.contentX1 };
      return <div key={`band-${index}`} style={{ marginTop }}>
        {band.rows.map((row, ri) => renderRow(row, span, ri))}
      </div>;
    }
    if (band.hasVerticalDivider) {
      return (
        <div
          key={`band-${index}`}
          className="grid items-start"
          style={{ marginTop, gridTemplateColumns: 'minmax(0, 1fr) 1px minmax(0, 1fr)', columnGap: '2%' }}
        >
          <div className="min-w-0">{band.left.map((row, ri) => renderRow(row, band.leftSpan, ri))}</div>
          <div aria-hidden="true" className="self-stretch bg-neutral-400" />
          <div className="min-w-0">{band.right.map((row, ri) => renderRow(row, band.rightSpan, ri))}</div>
        </div>
      );
    }
    return <div key={`band-${index}`} className="grid items-start"
      style={{ marginTop, gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', columnGap: '4%' }}>
      <div className="min-w-0">{band.left.map((row, ri) => renderRow(row, band.leftSpan, ri))}</div>
      <div className="min-w-0">{band.right.map((row, ri) => renderRow(row, band.rightSpan, ri))}</div>
    </div>;
  };

  const hasFlow = plan.bands.length > 0 || plan.unpositioned.length > 0;

  const fallbackContent = !hasFlow ? (
    <div contentEditable={editing} suppressContentEditableWarning spellCheck={false}
      className="whitespace-pre-wrap break-words text-[11px] leading-[1.4]">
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
      {/* No overflow clipping and aspect-ratio acts as a minimum height, so a long page grows instead of overlapping. */}
      <article
        className="relative w-full bg-white text-neutral-900 shadow-sm ring-1 ring-neutral-200"
        style={{
          aspectRatio: `${pageWidth} / ${pageHeight}`,
          fontFamily: 'Arial, Helvetica, sans-serif',
          boxSizing: 'border-box',
          padding: `${padTop}% ${padRight}% 5% ${padLeft}%`,
        }}
      >
        {plan.bands.map(renderBand)}
        {plan.unpositioned.length > 0 && <div style={{ marginTop: 8 }}>
          {plan.unpositioned.map(block => <div key={block.id} className="my-1">
            {renderContent(block, { block, x: 0, y: 0, width: contentW, height: 0 }, block.alignment || 'left')}
          </div>)}
        </div>}
        {fallbackContent}
        {!plan.bands.length && !plan.unpositioned.length && page.diagrams?.filter(asset => asset.dataUrl || asset.originalCropDataUrl).map(asset => (
          <figure key={asset.id} className="my-3 flex justify-center">
            <img src={asset.dataUrl || asset.originalCropDataUrl} alt={asset.caption || 'Document illustration'} className="max-h-[35%] max-w-full object-contain" />
          </figure>
        ))}
      </article>
    </div>
  </section>;
};
