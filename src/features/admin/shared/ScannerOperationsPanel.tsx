import React, { useMemo } from 'react';
import { Activity, ArrowRight, CheckCircle2, FileSearch, ScanLine, ShieldAlert, Table2, Timer } from 'lucide-react';
import type { AcademicDocumentRecord } from '../../../core/types';
import { SectionHeadingBar, SurfaceCard, TactileButton } from '../../../components/ui';

interface ScannerOperationsPanelProps {
  documents: AcademicDocumentRecord[];
  scopeLabel: string;
  onOpenScanner?: () => void;
  onOpenReview?: () => void;
}

const CAPABILITIES = [
  'Perspective correction + automatic deskew',
  'Shadow, fold and uneven-light correction',
  'Otsu / Wolf adaptive threshold candidates',
  'Curved text-line dewarping',
  'Low-confidence line re-read + word-level voting',
  'Fractions, equations, tables and diagrams',
];

export const ScannerOperationsPanel: React.FC<ScannerOperationsPanelProps> = ({
  documents,
  scopeLabel,
  onOpenScanner,
  onOpenReview,
}) => {
  const metrics = useMemo(() => {
    const confidenceValues = documents
      .map((doc) => doc.averageOcrConfidence)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const awaitingReview = documents.filter((doc) =>
      ['pending_review', 'flagged', 'resubmission_requested'].includes(doc.publicationStatus)
    ).length;
    const needsAttention = documents.filter((doc) =>
      doc.extractionQualityStatus === 'needs_review' ||
      doc.extractionQualityStatus === 'failed' ||
      (doc.extractionWarnings?.length ?? 0) > 0
    ).length;
    const failed = documents.filter((doc) => doc.extractionQualityStatus === 'failed').length;
    const successful = documents.filter((doc) =>
      doc.extractionQualityStatus === 'completed' ||
      doc.extractionQualityStatus === 'completed_with_warnings'
    ).length;
    const tableCount = documents.reduce((sum, doc) => sum + doc.tables.length, 0);
    const formulaCount = documents.reduce((sum, doc) => sum + doc.formulas.length, 0);
    const figureCount = documents.reduce((sum, doc) => sum + doc.diagrams.length, 0);
    const averageConfidence = confidenceValues.length
      ? Math.round(confidenceValues.reduce((sum, value) => sum + value, 0) / confidenceValues.length)
      : null;
    return {
      total: documents.length,
      awaitingReview,
      needsAttention,
      failed,
      successful,
      averageConfidence,
      tableCount,
      formulaCount,
      figureCount,
    };
  }, [documents]);

  return (
    <SurfaceCard tone="white" className="p-5 sm:p-6 space-y-4">
      <SectionHeadingBar
        icon={<ScanLine className="w-4 h-4" />}
        title="Scanner Operations"
        subtitle={`Live OCR and extraction activity · ${scopeLabel}`}
        right={
          <span className="inline-flex items-center gap-1.5 rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-2.5 py-1 text-[10px] font-bold text-[#15803D]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#16A34A]" />
            Local scanner ready
          </span>
        }
      />

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5">
        {[
          { label: 'Scanned files', value: metrics.total, icon: <FileSearch className="w-4 h-4" /> },
          { label: 'Awaiting review', value: metrics.awaitingReview, icon: <ShieldAlert className="w-4 h-4" /> },
          { label: 'Completed', value: metrics.successful, icon: <CheckCircle2 className="w-4 h-4" /> },
          { label: 'Need attention', value: metrics.needsAttention, icon: <Activity className="w-4 h-4" /> },
          { label: 'Average OCR', value: metrics.averageConfidence === null ? '—' : `${metrics.averageConfidence}%`, icon: <Timer className="w-4 h-4" /> },
        ].map((item) => (
          <div key={item.label} className="rounded-xl border border-[#1A1B20]/[0.08] bg-[#F7F8FA] p-3 space-y-1.5">
            <div className="flex items-center justify-between text-[#686C78]">
              <span className="text-[10px] font-semibold">{item.label}</span>
              {item.icon}
            </div>
            <p className="font-display font-mono-tabular text-xl sm:text-2xl font-extrabold text-[#1A1B20]">{item.value}</p>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[1.1fr_0.9fr] gap-4">
        <div className="rounded-2xl border border-[#1A1B20]/[0.08] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-bold text-[#1A1B20]">Active local scanning upgrades</p>
            <span className="text-[10px] font-semibold text-[#686C78]">No external OCR required</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {CAPABILITIES.map((capability) => (
              <div key={capability} className="flex items-start gap-2 text-[11px] text-[#3A3D47]">
                <CheckCircle2 className="w-3.5 h-3.5 text-[#15803D] shrink-0 mt-0.5" />
                <span>{capability}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-2xl border border-[#1A1B20]/[0.08] p-4 space-y-3">
          <p className="text-xs font-bold text-[#1A1B20]">Extracted content totals</p>
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl bg-[#F7F8FA] p-2.5">
              <Table2 className="w-4 h-4 text-[#686C78]" />
              <p className="mt-1 font-mono-tabular text-lg font-bold text-[#1A1B20]">{metrics.tableCount}</p>
              <p className="text-[10px] text-[#686C78]">Tables</p>
            </div>
            <div className="rounded-xl bg-[#F7F8FA] p-2.5">
              <span className="text-sm font-bold text-[#686C78]">ƒx</span>
              <p className="mt-1 font-mono-tabular text-lg font-bold text-[#1A1B20]">{metrics.formulaCount}</p>
              <p className="text-[10px] text-[#686C78]">Formulas</p>
            </div>
            <div className="rounded-xl bg-[#F7F8FA] p-2.5">
              <ScanLine className="w-4 h-4 text-[#686C78]" />
              <p className="mt-1 font-mono-tabular text-lg font-bold text-[#1A1B20]">{metrics.figureCount}</p>
              <p className="text-[10px] text-[#686C78]">Figures</p>
            </div>
          </div>
          {metrics.failed > 0 && (
            <p className="rounded-lg bg-[#FEF2F2] px-2.5 py-2 text-[11px] font-semibold text-[#B91C1C]">
              {metrics.failed} document(s) have a failed extraction and need a new scan.
            </p>
          )}
          <div className="flex flex-wrap gap-2 pt-1">
            {onOpenScanner && (
              <TactileButton variant="dark" size="sm" icon={<ScanLine className="w-3.5 h-3.5" />} onClick={onOpenScanner}>
                Open scanner
              </TactileButton>
            )}
            {onOpenReview && (
              <TactileButton variant="light" size="sm" icon={<ArrowRight className="w-3.5 h-3.5" />} onClick={onOpenReview}>
                Review queue ({metrics.awaitingReview})
              </TactileButton>
            )}
          </div>
        </div>
      </div>
    </SurfaceCard>
  );
};
