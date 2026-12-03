import React, { useCallback, useMemo, useState } from 'react';
import { ArrowLeft, CheckCircle2, FileText, Layers, Lightbulb } from 'lucide-react';
import type {
  ExtractedDiagramAsset,
  ExtractedFormula,
  ExtractedTable,
  ParsedExamQuestion,
  PastQuestionDoc,
} from '../core/types';
import { SearchField } from '../components/ui/SearchField';
import { SurfaceCard } from '../components/ui/SurfaceCard';
import { TactileButton } from '../components/ui/TactileButton';
import { AnswerSheet } from '../components/ui/AnswerSheet';
import {
  DiagramFigureBlock,
  ExtractedTableCard,
  KatexFormula,
  ReconstructedDocumentRenderer,
  RichInlineText,
} from '../components/academic/AcademicContentRenderer';
import { parseAcademicExamStructure } from '../services/intelligence/academicQuestionParser';
import bannerAshWaves from '../assets/images/banner_ash_waves.webp';
import { courseHeading } from '../core/docTitle';
import type { PaywallContext } from '../core/subscription';

interface PastQuestionReaderScreenProps {
  doc: PastQuestionDoc | null;
  onBack: () => void;
  onOpenPaywall?: (context?: PaywallContext) => void;
}

const stripLabel = (q: string) => q.replace(/^Q\d+\s*[:.)-]\s*/i, '');

interface QuestionRowProps {
  index: number;
  text: string;
  onOpen: (index: number) => void;
}

const QuestionRow: React.FC<QuestionRowProps> = React.memo(({ index, text, onOpen }) => (
  <li className="flex gap-3">
    <span className="w-6 shrink-0 pt-px font-serif text-[15px] font-bold tabular-nums text-[#1A1B20]">
      {index + 1}.
    </span>
    <div className="min-w-0 flex-1">
      <RichInlineText text={text} className="font-serif text-[16px] leading-[1.7] text-[#1A1B20]" />
      <button
        type="button"
        onClick={() => onOpen(index)}
        className="mt-3 inline-flex h-9 cursor-pointer items-center gap-2 rounded-full bg-[#1D1E23] px-4 text-xs font-semibold text-white transition-transform duration-150 active:scale-[0.96]"
      >
        <Lightbulb className="h-3.5 w-3.5" />
        View answer
      </button>
    </div>
  </li>
));
QuestionRow.displayName = 'QuestionRow';

interface InteractiveExamQuestionCardProps {
  question: ParsedExamQuestion;
  selectedOption?: string;
  onSelectOption: (questionId: string, optionLabel: string) => void;
  onClearOption: (questionId: string) => void;
  answerIndex: number | null;
  onOpenAnswer: (index: number) => void;
  tables: ExtractedTable[];
  diagrams: ExtractedDiagramAsset[];
  formulas: ExtractedFormula[];
}

const InteractiveExamQuestionCard: React.FC<InteractiveExamQuestionCardProps> = ({
  question,
  selectedOption,
  onSelectOption,
  onClearOption,
  answerIndex,
  onOpenAnswer,
  tables,
  diagrams,
  formulas,
}) => (
  <article className="rounded-2xl border border-[#1A1B20]/10 bg-[#F6F7F9]/55 p-4 sm:p-5 space-y-3.5">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="flex items-start gap-2.5 min-w-0 flex-1">
        <span className="inline-flex min-w-[28px] h-7 px-2 items-center justify-center rounded-lg bg-[#1D1E23] font-mono-tabular text-xs font-bold text-white shrink-0">
          {question.questionNumber}
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          {question.section && (
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#686C78]">
              {question.section}
            </p>
          )}
          <RichInlineText
            text={question.stem}
            className="font-serif text-[15px] sm:text-[16px] leading-[1.65] text-[#1A1B20]"
          />
        </div>
      </div>
      {question.marks && (
        <span className="rounded-lg bg-white border border-[#1A1B20]/10 px-2 py-0.5 font-mono-tabular text-[11px] font-semibold text-[#505460] shrink-0">
          {question.marks}
        </span>
      )}
    </div>

    {formulas.length > 0 && (
      <div className="space-y-2">
        {formulas.map((f) => (
          <div
            key={f.id}
            className="rounded-xl bg-white border border-[#1A1B20]/[0.08] px-3 py-2 overflow-x-auto"
          >
            <KatexFormula latex={f.latex} displayMode={f.displayMode} />
          </div>
        ))}
      </div>
    )}

    {tables.length > 0 && (
      <div className="space-y-2">
        {tables.map((t) => (
          <ExtractedTableCard key={t.id} table={t} variant="student" />
        ))}
      </div>
    )}

    {diagrams.length > 0 && (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {diagrams.map((d) => (
          <DiagramFigureBlock key={d.id} diag={d} variant="student" />
        ))}
      </div>
    )}

    {question.subquestions.length > 0 && (
      <div className="space-y-2 pl-2 sm:pl-4 border-l-2 border-[#1A1B20]/15">
        {question.subquestions.map((sub) => (
          <div key={sub.id} className="space-y-1.5">
            <div className="flex items-start gap-2">
              <span className="font-mono-tabular text-xs font-bold text-[#1A1B20] pt-0.5 shrink-0">
                {sub.label}
              </span>
              <div className="min-w-0 flex-1">
                <RichInlineText
                  text={sub.text}
                  className="text-sm leading-relaxed text-[#2D303A]"
                />
              </div>
              {sub.marks && (
                <span className="font-mono-tabular text-[10px] text-[#686C78] shrink-0">
                  {sub.marks}
                </span>
              )}
            </div>
            {sub.options.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pl-5">
                {sub.options.map((opt) => (
                  <div
                    key={opt.label}
                    className="rounded-xl bg-white border border-[#1A1B20]/10 px-3 py-1.5 text-xs text-[#3A3D47]"
                  >
                    <span className="font-mono-tabular font-bold text-[#1A1B20] mr-1.5">
                      ({opt.label})
                    </span>
                    <RichInlineText text={opt.text} className="inline text-xs text-[#3A3D47]" />
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    )}

    {question.options.length > 0 && (
      <div className="space-y-2">
        <div role="radiogroup" aria-label={`Question ${question.questionNumber} options`} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {question.options.map((opt) => {
            const isSelected = selectedOption === opt.label;
            return (
              <button
                key={opt.label}
                type="button"
                role="radio"
                aria-checked={isSelected}
                onClick={() => onSelectOption(question.id, opt.label)}
                className={`flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-[#1D1E23] bg-[#1D1E23] text-white'
                    : 'border-[#1A1B20]/10 bg-white text-[#1A1B20] hover:bg-[#F6F7F9]'
                }`}
              >
                <span
                  className={`mt-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full font-mono-tabular text-[11px] font-bold shrink-0 ${
                    isSelected ? 'bg-white text-[#1D1E23]' : 'bg-[#F2F4F7] text-[#1A1B20]'
                  }`}
                >
                  {opt.label}
                </span>
                <span className="min-w-0 flex-1 text-xs sm:text-sm leading-snug">
                  <RichInlineText
                    text={opt.text}
                    className={`inline text-xs sm:text-sm ${
                      isSelected ? 'text-white' : 'text-[#2D303A]'
                    }`}
                  />
                </span>
                {isSelected && <CheckCircle2 className="h-4 w-4 text-[#4ADE80] shrink-0 mt-0.5" />}
              </button>
            );
          })}
        </div>
        {selectedOption && (
          <div className="flex items-center justify-between text-[11px] text-[#505460]">
            <span>Selected option {selectedOption}</span>
            <button
              type="button"
              onClick={() => onClearOption(question.id)}
              className="font-semibold underline underline-offset-2 cursor-pointer hover:text-[#1A1B20]"
            >
              Clear selection
            </button>
          </div>
        )}
      </div>
    )}

    {answerIndex !== null && (
      <div className="pt-1">
        <button
          type="button"
          onClick={() => onOpenAnswer(answerIndex)}
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[#1D1E23] px-3.5 text-xs font-semibold text-white transition-transform duration-150 active:scale-[0.96]"
        >
          <Lightbulb className="h-3.5 w-3.5" />
          View answer
        </button>
      </div>
    )}
  </article>
);

export const PastQuestionReaderScreen: React.FC<PastQuestionReaderScreenProps> = ({
  doc,
  onBack,
}) => {
  const [inlineQuery, setInlineQuery] = useState('');
  const [sheet, setSheet] = useState<{ index: number; open: boolean } | null>(null);
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});

  const hasReconstructedPages = Boolean(
    doc?.reconstructedPages &&
      doc.reconstructedPages.some((pg) => (pg.blocks && pg.blocks.length > 0) || pg.text.trim())
  );

  const effectiveStructure = useMemo(() => {
    if (!doc) return null;
    if (doc.academicStructure && doc.academicStructure.questions.length > 0) {
      return doc.academicStructure;
    }
    if (doc.reconstructedPages && doc.reconstructedPages.length > 0) {
      const parsed = parseAcademicExamStructure({
        pages: doc.reconstructedPages,
        fileName: doc.originalFileName,
      });
      if (parsed.questions.length > 0) return parsed;
    }
    return null;
  }, [doc]);

  const hasInteractiveQuestions = Boolean(
    effectiveStructure && effectiveStructure.questions.length > 0
  );

  const [readerMode, setReaderMode] = useState<'sheet' | 'exam'>(
    hasReconstructedPages ? 'sheet' : 'exam'
  );

  const activeMode: 'sheet' | 'exam' =
    readerMode === 'sheet' && !hasReconstructedPages
      ? 'exam'
      : readerMode === 'exam' && !hasInteractiveQuestions && doc?.questions.length === 0
        ? 'sheet'
        : readerMode;

  const openAnswer = useCallback((index: number) => {
    setSheet({ index, open: true });
  }, []);
  const closeAnswer = useCallback(() => {
    setSheet((cur) => (cur ? { ...cur, open: false } : cur));
  }, []);
  const exitedAnswer = useCallback(() => {
    setSheet((cur) => (cur && !cur.open ? null : cur));
  }, []);

  const handleSelectOption = useCallback((questionId: string, optionLabel: string) => {
    setSelectedOptions((prev) => ({ ...prev, [questionId]: optionLabel }));
  }, []);
  const handleClearOption = useCallback((questionId: string) => {
    setSelectedOptions((prev) => {
      const copy = { ...prev };
      delete copy[questionId];
      return copy;
    });
  }, []);

  const assetMaps = useMemo(() => {
    const tables = new Map<string, ExtractedTable>();
    const diagrams = new Map<string, ExtractedDiagramAsset>();
    const formulas = new Map<string, ExtractedFormula>();
    for (const pg of doc?.reconstructedPages ?? []) {
      for (const t of pg.tables ?? []) tables.set(t.id, t);
      for (const d of pg.diagrams ?? []) {
        if (d.kind !== 'logo') diagrams.set(d.id, d);
      }
      for (const f of pg.formulas ?? []) formulas.set(f.id, f);
    }
    return { tables, diagrams, formulas };
  }, [doc]);

  const headerLines = useMemo(
    () => (doc ? doc.extractedText.split('\n').map((l) => l.trim()).filter(Boolean) : []),
    [doc]
  );

  const questionBlockKeyToIndex = useMemo(() => {
    const map = new Map<string, number>();
    if (!doc?.reconstructedPages || doc.reconstructedPages.length === 0 || doc.questions.length === 0) {
      return map;
    }
    const used = new Set<number>();
    const normalizePlain = (s: string) =>
      s
        .replace(/\$+/g, '')
        .replace(/[^a-z0-9]+/gi, ' ')
        .trim()
        .toLowerCase();
    const qNorms = doc.questions.map((q) => normalizePlain(stripLabel(q)));
    const orderedPages = [...doc.reconstructedPages].sort((a, b) => a.pageNumber - b.pageNumber);

    for (const pg of orderedPages) {
      const blocks = pg.blocks ?? [];
      blocks.forEach((blk, bIdx) => {
        if (blk.kind !== 'question' || !blk.text) return;
        const blkPlain = normalizePlain(blk.text);
        let bestIdx = -1;
        for (let i = 0; i < qNorms.length; i += 1) {
          if (used.has(i)) continue;
          const needleSlice = blkPlain.slice(0, 28);
          if (needleSlice && qNorms[i].includes(needleSlice)) {
            bestIdx = i;
            break;
          }
        }
        if (bestIdx === -1 && blk.label) {
          const numM = blk.label.match(/\d+/);
          if (numM) {
            const candidate = Number(numM[0]) - 1;
            if (candidate >= 0 && candidate < doc.questions.length && !used.has(candidate)) {
              bestIdx = candidate;
            }
          }
        }
        if (bestIdx === -1) {
          bestIdx = doc.questions.findIndex((_, i) => !used.has(i));
        }
        if (bestIdx >= 0) {
          used.add(bestIdx);
          map.set(`${pg.pageNumber}:${bIdx}`, bestIdx);
        }
      });
    }
    return map;
  }, [doc]);

  const reconstructedHasSearchMatch = useMemo(() => {
    const needle = inlineQuery.trim().toLowerCase();
    if (!needle || !doc?.reconstructedPages) return true;
    return doc.reconstructedPages.some((pg) => {
      if (pg.text.toLowerCase().includes(needle)) return true;
      return (pg.blocks ?? []).some(
        (b) =>
          (b.text && b.text.toLowerCase().includes(needle)) ||
          (b.latex && b.latex.toLowerCase().includes(needle)) ||
          (b.table &&
            (b.table.caption?.toLowerCase().includes(needle) ||
              b.table.headers.some((h) => h.toLowerCase().includes(needle)) ||
              b.table.rows.some((r) => r.some((c) => c.toLowerCase().includes(needle)))))
      );
    });
  }, [doc, inlineQuery]);

  if (!doc) {
    return (
      <SurfaceCard tone="white" className="text-center py-12 page-enter">
        <p className="font-display text-lg font-bold text-[#1A1B20]">
          Select a past question
        </p>
        <p className="text-sm text-[#686C78] mt-1">
          Choose any course from Home to open its indexed questions.
        </p>
        <div className="mt-5 flex justify-center">
          <TactileButton variant="dark" onClick={onBack}>
            Back
          </TactileButton>
        </div>
      </SurfaceCard>
    );
  }

  const needle = inlineQuery.trim().toLowerCase();
  const matchingQuestions = doc.questions
    .map((q, index) => ({ index, text: stripLabel(q) }))
    .filter((q) => (needle ? q.text.toLowerCase().includes(needle) : true));

  const matchingStructuredQuestions = (effectiveStructure?.questions ?? []).filter((q) => {
    if (!needle) return true;
    const hay = [
      q.questionNumber,
      q.stem,
      ...q.options.map((o) => o.text),
      ...q.subquestions.map((s) => `${s.label} ${s.text}`),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(needle);
  });

  const resolveAnswerIndex = (q: ParsedExamQuestion, idx: number): number | null => {
    if (doc.questions.length === 0) return null;
    const normStem = q.stem.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 26);
    const stemMatch = normStem
      ? doc.questions.findIndex((raw) =>
          raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').includes(normStem)
        )
      : -1;
    if (stemMatch >= 0) return stemMatch;
    const qNum = parseInt(q.questionNumber, 10);
    if (Number.isFinite(qNum) && qNum >= 1 && qNum <= doc.questions.length) {
      return qNum - 1;
    }
    return idx < doc.questions.length ? idx : null;
  };

  return (
    <div className="space-y-5 page-enter">
      {/* Document Header: same dark ash wave look as the home banner, kept compact */}
      <div className="relative overflow-hidden rounded-3xl bg-[#1D1E23] px-5 py-5 text-white shadow-[0_12px_28px_-10px_rgba(24,25,30,0.36)]">
        <img
          src={bannerAshWaves}
          alt=""
          aria-hidden="true"
          width={1200}
          height={670}
          decoding="async"
          className="pointer-events-none select-none absolute inset-0 h-full w-full object-cover object-center opacity-85"
        />
        <div
          aria-hidden="true"
          className="absolute inset-0"
          style={{
            background:
              'linear-gradient(180deg, rgba(18,19,24,0.72) 0%, rgba(22,23,29,0.48) 52%, rgba(24,25,30,0.78) 100%)',
          }}
        />
        <div className="relative">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TactileButton
              variant="light"
              size="sm"
              icon={<ArrowLeft className="w-4 h-4" />}
              onClick={onBack}
            >
              Back
            </TactileButton>

            {hasReconstructedPages && (hasInteractiveQuestions || doc.questions.length > 0) && (
              <div className="inline-flex rounded-full bg-white/15 backdrop-blur-sm p-1 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setReaderMode('sheet')}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 cursor-pointer transition-colors ${
                    activeMode === 'sheet'
                      ? 'bg-white text-[#1D1E23]'
                      : 'text-white/85 hover:text-white'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Document Sheet</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReaderMode('exam')}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 cursor-pointer transition-colors ${
                    activeMode === 'exam'
                      ? 'bg-white text-[#1D1E23]'
                      : 'text-white/85 hover:text-white'
                  }`}
                >
                  <Layers className="w-3.5 h-3.5" />
                  <span>Interactive Exam</span>
                </button>
              </div>
            )}
          </div>

          <h1 className="mt-3.5 font-display text-[32px] sm:text-[40px] font-extrabold tracking-tight leading-[1.1]">
            {courseHeading(doc)}
          </h1>
          <p className="mt-1.5 text-xs text-[#C3C7D2] font-mono-tabular">
            {doc.session} · {doc.level}
          </p>

          <SearchField
            value={inlineQuery}
            onChange={setInlineQuery}
            placeholder={`Search inside ${doc.courseCode}...`}
          />
        </div>
      </div>

      <article className="rounded-3xl border border-[#1A1B20]/[0.08] bg-white px-5 py-6 shadow-[0_2px_12px_-6px_rgba(24,25,30,0.1)] sm:px-8 sm:py-8">
        {activeMode === 'sheet' && hasReconstructedPages && doc.reconstructedPages ? (
          !reconstructedHasSearchMatch ? (
            <p className="py-8 text-center text-sm text-[#686C78]">
              Nothing in this paper matches &ldquo;{inlineQuery}&rdquo;.
            </p>
          ) : (
            <ReconstructedDocumentRenderer
              pages={doc.reconstructedPages}
              variant="student"
              searchQuery={inlineQuery}
              renderQuestionAction={(_qText, _qLabel, blockIdx, pageNumber) => {
                const qIndex = questionBlockKeyToIndex.get(`${pageNumber}:${blockIdx}`);
                if (qIndex === undefined) return null;
                return (
                  <button
                    type="button"
                    onClick={() => openAnswer(qIndex)}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-[#1D1E23] px-3.5 text-xs font-semibold text-white transition-transform duration-150 active:scale-[0.96]"
                  >
                    <Lightbulb className="h-3.5 w-3.5" />
                    View answer
                  </button>
                );
              }}
            />
          )
        ) : hasInteractiveQuestions && effectiveStructure ? (
          <div className="space-y-5">
            {effectiveStructure.instructions.length > 0 && (
              <div className="rounded-2xl bg-[#F6F7F9] border border-[#1A1B20]/[0.08] px-4 py-3 text-xs text-[#3A3D47]">
                <p className="font-display font-bold text-[#1A1B20] mb-1">Instructions</p>
                {effectiveStructure.instructions.map((ins, idx) => (
                  <p key={idx}>{ins}</p>
                ))}
              </div>
            )}

            {matchingStructuredQuestions.length === 0 ? (
              <p className="py-8 text-center text-sm text-[#686C78]">
                No questions match "{inlineQuery}".
              </p>
            ) : (
              <div className="space-y-4">
                {matchingStructuredQuestions.map((q, idx) => (
                  <InteractiveExamQuestionCard
                    key={q.id}
                    question={q}
                    selectedOption={selectedOptions[q.id]}
                    onSelectOption={handleSelectOption}
                    onClearOption={handleClearOption}
                    answerIndex={resolveAnswerIndex(q, idx)}
                    onOpenAnswer={openAnswer}
                    tables={q.tableIds
                      .map((id) => assetMaps.tables.get(id))
                      .filter((t): t is ExtractedTable => Boolean(t))}
                    diagrams={q.diagramIds
                      .map((id) => assetMaps.diagrams.get(id))
                      .filter((d): d is ExtractedDiagramAsset => Boolean(d))}
                    formulas={q.formulaIds
                      .map((id) => assetMaps.formulas.get(id))
                      .filter((f): f is ExtractedFormula => Boolean(f))}
                  />
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {headerLines.length > 0 && (
              <header className="border-b-[3px] border-double border-[#1A1B20]/50 pb-4 text-center font-serif text-[#1A1B20]">
                <p className="text-balance text-[13px] font-bold leading-5 tracking-[0.04em]">
                  {headerLines[0]}
                </p>
                {headerLines.slice(1).map((line, i) => (
                  <p key={i} className="mt-0.5 text-balance text-[12px] leading-5 text-[#3A3D47]">
                    {line}
                  </p>
                ))}
              </header>
            )}

            {doc.questions.length === 0 ? (
              doc.extractedText.trim() ? (
                <div className="mt-6 space-y-4 font-serif text-[15px] leading-7 text-[#1A1B20]">
                  {doc.extractedText
                    .split(/\n{2,}/)
                    .map((para) => para.trim())
                    .filter(Boolean)
                    .map((para, i) => (
                      <p key={i} className="whitespace-pre-wrap">
                        {para}
                      </p>
                    ))}
                </div>
              ) : (
                <p className="py-8 text-center text-sm text-[#686C78]">
                  The text of this document could not be read.
                </p>
              )
            ) : matchingQuestions.length === 0 ? (
              <p className="py-8 text-center text-sm text-[#686C78]">
                No questions match "{inlineQuery}".
              </p>
            ) : (
              <ol className="mt-6 space-y-7">
                {matchingQuestions.map((q) => (
                  <QuestionRow
                    key={q.index}
                    index={q.index}
                    text={q.text}
                    onOpen={openAnswer}
                  />
                ))}
              </ol>
            )}
          </>
        )}
      </article>

      {sheet && (
        <AnswerSheet
          open={sheet.open}
          number={sheet.index + 1}
          question={stripLabel(doc.questions[sheet.index] ?? '')}
          solution={doc.solutions?.[sheet.index] ?? null}
          onClose={closeAnswer}
          onExited={exitedAnswer}
        />
      )}
    </div>
  );
};

