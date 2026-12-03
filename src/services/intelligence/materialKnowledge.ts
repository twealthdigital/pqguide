import type {
  MaterialConcept,
  MaterialDefinition,
  MaterialExplanation,
  MaterialFormula,
  MaterialImportantSection,
  MaterialKnowledge,
  MaterialRelationship,
  MaterialTopic,
  StudyMaterial,
} from '../../core/types';

/**
 * MATERIAL KNOWLEDGE (Step 16)
 *
 * Reads the text of a study material and extracts what it actually says:
 * topics, key terms, definitions, formulas, explanations, how they relate and
 * which sections matter most. Everything is read from the material itself and
 * carries the section it came from. Nothing is invented: a material with too
 * little readable text yields an empty result that says so.
 */

export const KNOWLEDGE_VERSION = 1;
const MIN_WORDS = 40;

type MaterialText = Pick<StudyMaterial, 'sections' | 'extractedText' | 'title'>;
interface Block {
  heading: string;
  depth: number;
  text: string;
}

const STOP = new Set(
  ('a an and are as at be been being but by can could did do does for from had has have he her his how i if in into is it its may might more most must no nor not of on or our out over she should so some such than that the their them then there these they this those through to under up us was we were what when where which while who why will with would you your also about after again all any because before between both each few other only own same too very just use used using shown given case cases following example examples chapter section lecture topic unit module page note notes figure table'
  ).split(' ')
);
const PRONOUN_START = /^(this|that|these|those|it|they|he|she|there|which|what|here|we|you|i)\b/i;

function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}-${text.length}`;
}

const words = (s: string): string[] => s.toLowerCase().match(/[a-z][a-z\-']{1,}/g) ?? [];
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();
const stripNumbering = (s: string): string =>
  clean(s.replace(/^(chapter|topic|unit|module|lecture|section)\s+\d+[.:)\-–]*\s*/i, '').replace(/^\d+(\.\d+)*[.)]?\s+/, ''));

function splitSentences(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z(])/))
    .map(clean)
    .filter((s) => s.length > 2);
}

function headingDepth(line: string, prevBlank: boolean, nextHasText: boolean): number {
  const t = line.trim();
  if (t.length < 3 || t.length > 90 || /[.,;?]$/.test(t) || t.includes('=')) return 0;
  if (/^(chapter|topic|unit|module|lecture|section)\s+\d+/i.test(t)) return 1;
  const num = /^(\d+(?:\.\d+)*)[.)]?\s+[A-Za-z]/.exec(t);
  if (num && t.split(/\s+/).length <= 12) return num[1].split('.').length;
  if (/^[A-Z0-9][A-Z0-9 &:\-–/()]+$/.test(t) && /[A-Z]{3}/.test(t)) return 1;
  const w = t.split(/\s+/);
  if (prevBlank && nextHasText && w.length <= 7 && /^[A-Z]/.test(t) && !/[:]$/.test(t) === true) return 2;
  return 0;
}

function blocksFromText(text: string): Block[] {
  const lines = text.replace(/\r/g, '').split('\n');
  const blocks: Block[] = [];
  let cur: Block = { heading: '', depth: 1, text: '' };
  lines.forEach((raw, i) => {
    const prevBlank = i === 0 || !lines[i - 1].trim();
    const nextHasText = i + 1 < lines.length && Boolean(lines[i + 1].trim());
    const depth = headingDepth(raw, prevBlank, nextHasText);
    if (depth > 0) {
      if (cur.heading || cur.text.trim()) blocks.push(cur);
      cur = { heading: stripNumbering(raw), depth, text: '' };
    } else {
      cur.text += `${raw}\n`;
    }
  });
  if (cur.heading || cur.text.trim()) blocks.push(cur);
  return blocks;
}

function blocksFromSections(sections: StudyMaterial['sections']): Block[] {
  return sections.map((s) => ({
    heading: clean(s.heading || ''),
    depth: 1,
    text: [...(s.paragraphs ?? []), ...(s.points ?? []).map((p) => `- ${p}`)].join('\n'),
  }));
}

function getBlocks(m: MaterialText): { blocks: Block[]; full: string } {
  const fromSections = blocksFromSections(m.sections ?? []);
  const sectionWords = fromSections.reduce((n, b) => n + words(b.text).length, 0);
  const blocks =
    sectionWords >= MIN_WORDS || !m.extractedText ? fromSections : blocksFromText(m.extractedText);
  const full = blocks.map((b) => `${b.heading}\n${b.text}`).join('\n');
  return { blocks, full };
}

const DEF_PATTERNS: RegExp[] = [
  /^(?:definition|def\.?)\s*[:\-–]\s*(.{2,60}?)\s*(?:[:\-–]|\bis\b|\bare\b|\bmeans\b)\s+(.+)$/i,
  /^(?:the\s+|a\s+|an\s+)?([A-Za-z][\w\- ]{1,50}?)\s+(?:is|are)\s+defined\s+as\s+(.+)$/i,
  /^(?:the\s+|a\s+|an\s+)?([A-Za-z][\w\- ]{1,50}?)\s+(?:refers to|means|denotes|is called|is known as|can be defined as)\s+(.+)$/i,
  /^(?:the\s+|a\s+|an\s+)?([A-Za-z][\w\- ]{1,40}?)\s+(?:is|are)\s+(?:a|an|the)\s+(.{15,})$/i,
];

function extractDefinition(sentence: string): { term: string; definition: string } | null {
  if (sentence.length > 260) return null;
  for (let i = 0; i < DEF_PATTERNS.length; i++) {
    const m = DEF_PATTERNS[i].exec(sentence);
    if (!m) continue;
    const term = clean(m[1].replace(/^(the|a|an)\s+/i, ''));
    const tw = term.split(/\s+/);
    if (tw.length > (i === 3 ? 3 : 5) || PRONOUN_START.test(term)) continue;
    if (tw.every((w) => STOP.has(w.toLowerCase()))) continue;
    if (/\b(example|figure|table|question)\b/i.test(term)) continue;
    return { term, definition: clip(clean(m[2]).replace(/[.]+$/, ''), 280) };
  }
  return null;
}

const MATH_CHARS = /[∫∑√π∂Δθλμσ^]|\\frac|\\int|\\sum|\\sqrt/;

function extractFormulas(block: Block): MaterialFormula[] {
  const out: MaterialFormula[] = [];
  const section = block.heading || 'Untitled section';
  for (const raw of block.text.split('\n')) {
    const line = clean(raw.replace(/^-\s+/, ''));
    if (!line) continue;
    const latex = [...line.matchAll(/\$\$?([^$]{2,120})\$\$?/g)].map((x) => clean(x[1]));
    if (latex.length) {
      latex.forEach((expr) => out.push({ expression: expr, section }));
      continue;
    }
    let name: string | undefined;
    let body = line;
    const colon = /^([A-Za-z][A-Za-z \-']{2,40}):\s+(.+)$/.exec(line);
    if (colon && colon[1].split(/\s+/).length <= 5) {
      name = clean(colon[1]);
      body = colon[2];
    }
    if (body.length > 120 || body.length < 3) continue;
    const hasRel = /[=≈≤≥]/.test(body);
    const hasMath = MATH_CHARS.test(body) || /\d/.test(body) || /[+\-*/]/.test(body);
    const longWords = (body.match(/[A-Za-z]{4,}/g) ?? []).filter((w) => !/^(sin|cos|tan|log|sqrt|lim|exp|max|min|sinh|cosh|tanh)$/i.test(w));
    if ((hasRel && hasMath && longWords.length <= 3) || /[∫∑√]/.test(body)) {
      if (/[.]$/.test(body) && longWords.length > 1) continue;
      out.push({ expression: body.replace(/[.]$/, ''), ...(name ? { name } : {}), section });
    }
  }
  return out;
}

function extractExplanations(block: Block): MaterialExplanation[] {
  const out: MaterialExplanation[] = [];
  const topic = block.heading || 'Untitled section';
  for (const s of splitSentences(block.text)) {
    if (s.length < 25 || s.length > 400) continue;
    let kind: MaterialExplanation['kind'] | null = null;
    if (/\b(for example|for instance|e\.g\.|suppose|consider the)\b/i.test(s)) kind = 'example';
    else if (/\b(because|therefore|hence|thus|this means|which means|as a result|so that|the reason)\b/i.test(s)) kind = 'reason';
    else if (/\b(in other words|that is,|i\.e\.|works by|is used to|allows us to)\b/i.test(s)) kind = 'explanation';
    if (kind) out.push({ kind, topic, text: clip(s, 300) });
  }
  return out;
}

function termCounts(text: string): { uni: Map<string, number>; bi: Map<string, number> } {
  const toks = words(text);
  const uni = new Map<string, number>();
  const bi = new Map<string, number>();
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i];
    if (w.length < 3 || STOP.has(w)) continue;
    uni.set(w, (uni.get(w) ?? 0) + 1);
    const n = toks[i + 1];
    if (n && n.length >= 3 && !STOP.has(n)) {
      const k = `${w} ${n}`;
      bi.set(k, (bi.get(k) ?? 0) + 1);
    }
  }
  return { uni, bi };
}

const topKeys = (m: Map<string, number>, n: number, min: number): string[] =>
  [...m.entries()]
    .filter(([, c]) => c >= min)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([k]) => k);

const IMPORTANT_CUES = /\b(important|note that|remember|key (?:point|idea|concept)|must|essential|always|never forget|crucial)\b/gi;
const BUILDS_ON_CUES = /\b(recall|previously|builds? on|earlier|extends?|as we saw|from the last|prerequisite)\b/i;

function emptyKnowledge(text: string, sectionCount: number, notes: string[]): MaterialKnowledge {
  return {
    version: KNOWLEDGE_VERSION,
    analyzedAt: new Date().toISOString(),
    textFingerprint: fingerprint(text),
    readable: false,
    wordCount: words(text).length,
    sectionCount,
    topics: [],
    concepts: [],
    definitions: [],
    formulas: [],
    explanations: [],
    relationships: [],
    importantSections: [],
    notes,
  };
}

export function analyzeMaterial(material: MaterialText): MaterialKnowledge {
  const { blocks, full } = getBlocks(material);
  const wordCount = words(full).length;
  if (wordCount < MIN_WORDS) {
    return emptyKnowledge(full, blocks.length, [
      'Too little readable text to analyse (the file may be scanned or image-only). Nothing was inferred.',
    ]);
  }

  const notes: string[] = [];
  const headed = blocks.filter((b) => b.heading);
  const sectionName = (b: Block) => b.heading || 'Untitled section';

  const definitions: MaterialDefinition[] = [];
  const formulas: MaterialFormula[] = [];
  const explanations: MaterialExplanation[] = [];
  const seenTerm = new Set<string>();
  const seenFormula = new Set<string>();

  for (const b of blocks) {
    for (const s of splitSentences(b.text)) {
      const d = extractDefinition(s);
      if (d && !seenTerm.has(d.term.toLowerCase())) {
        seenTerm.add(d.term.toLowerCase());
        definitions.push({ ...d, section: sectionName(b) });
      }
    }
    for (const f of extractFormulas(b)) {
      const key = f.expression.replace(/\s+/g, '');
      if (!seenFormula.has(key)) {
        seenFormula.add(key);
        formulas.push(f);
      }
    }
    explanations.push(...extractExplanations(b));
  }

  // Concepts: frequent terms plus every defined term and heading term.
  const all = termCounts(full);
  const headingText = headed.map((b) => b.heading.toLowerCase()).join(' | ');
  const candidates = new Map<string, number>();
  for (const k of topKeys(all.bi, 25, 2)) candidates.set(k, all.bi.get(k)!);
  for (const k of topKeys(all.uni, 40, 3)) {
    if ([...candidates.keys()].some((c) => c.split(' ').includes(k) && (all.bi.get(c) ?? 0) >= (all.uni.get(k) ?? 0) * 0.6)) continue;
    candidates.set(k, all.uni.get(k)!);
  }
  const countOf = (term: string) =>
    (full.toLowerCase().match(new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g')) ?? []).length;
  for (const d of definitions) {
    const t = d.term.toLowerCase();
    if (!candidates.has(t)) candidates.set(t, Math.max(1, countOf(t)));
  }
  const maxMentions = Math.max(1, ...candidates.values());
  const concepts: MaterialConcept[] = [...candidates.entries()]
    .map(([term, mentions]) => ({
      term,
      mentions,
      weight: Math.round((mentions / maxMentions) * 100) / 100,
      defined: seenTerm.has(term),
      inHeading: headingText.includes(term),
    }))
    .sort((a, b) => Number(b.defined) - Number(a.defined) || b.mentions - a.mentions || a.term.localeCompare(b.term))
    .slice(0, 30);

  // Topics from headings (with parent/child depth), else from frequent terms.
  const topics: MaterialTopic[] = [];
  const stack: Array<{ name: string; depth: number }> = [];
  for (const b of headed) {
    while (stack.length && stack[stack.length - 1].depth >= b.depth) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].name : undefined;
    stack.push({ name: b.heading, depth: b.depth });
    const bc = termCounts(b.text);
    const sentences = splitSentences(b.text);
    topics.push({
      name: b.heading,
      depth: b.depth,
      ...(parent ? { parent } : {}),
      summary: clip(sentences[0] ?? '', 200),
      keywords: topKeys(bc.uni, 5, 1),
      definitionCount: definitions.filter((d) => d.section === b.heading).length,
      formulaCount: formulas.filter((f) => f.section === b.heading).length,
      wordCount: words(b.text).length,
    });
  }
  if (topics.length === 0) {
    notes.push('No section headings were found, so topics are taken from the most frequent terms.');
    for (const c of concepts.slice(0, 5)) {
      const s = splitSentences(full).find((x) => x.toLowerCase().includes(c.term)) ?? '';
      topics.push({
        name: c.term,
        depth: 1,
        summary: clip(s, 200),
        keywords: [c.term],
        definitionCount: c.defined ? 1 : 0,
        formulaCount: 0,
        wordCount: c.mentions,
      });
    }
  }

  // Relationships, each with the evidence that supports it.
  const rels: MaterialRelationship[] = [];
  const relKey = new Set<string>();
  const addRel = (r: MaterialRelationship) => {
    const k = `${r.from}|${r.type}|${r.to}`;
    if (relKey.has(k) || r.from === r.to) return;
    relKey.add(k);
    rels.push(r);
  };
  for (const t of topics) if (t.parent) addRel({ from: t.name, to: t.parent, type: 'part_of', evidence: t.name });
  for (const d of definitions) addRel({ from: d.term, to: d.section, type: 'defined_in', evidence: clip(d.definition, 120) });
  for (const f of formulas) addRel({ from: f.section, to: f.name ?? f.expression, type: 'uses_formula', evidence: f.expression });
  headed.forEach((b, i) => {
    const earlier = headed.slice(0, i).filter((e) => e.heading.length >= 4 && e.heading !== b.heading);
    for (const s of splitSentences(b.text)) {
      for (const e of earlier) {
        if (new RegExp(`\\b${e.heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(s)) {
          addRel({ from: b.heading, to: e.heading, type: BUILDS_ON_CUES.test(s) ? 'builds_on' : 'related_to', evidence: clip(s, 160) });
        }
      }
    }
  });
  const top = concepts.slice(0, 12).map((c) => c.term);
  const pair = new Map<string, number>();
  for (const s of splitSentences(full)) {
    const low = s.toLowerCase();
    const present = top.filter((t) => low.includes(t));
    for (let i = 0; i < present.length; i++)
      for (let j = i + 1; j < present.length; j++) {
        if (present[i].includes(present[j]) || present[j].includes(present[i])) continue;
        const k = [present[i], present[j]].sort().join('|');
        pair.set(k, (pair.get(k) ?? 0) + 1);
      }
  }
  [...pair.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .forEach(([k, n]) => {
      const [a, b] = k.split('|');
      addRel({ from: a, to: b, type: 'related_to', evidence: `appear together in ${n} sentences` });
    });

  // Important sections: scored from what each section really contains.
  const important: MaterialImportantSection[] = [];
  for (const b of headed) {
    const reasons: string[] = [];
    const defs = definitions.filter((d) => d.section === b.heading).length;
    const forms = formulas.filter((f) => f.section === b.heading).length;
    const cues = (b.text.match(IMPORTANT_CUES) ?? []).length;
    const wc = words(b.text).length;
    if (defs) reasons.push(`${defs} definition${defs > 1 ? 's' : ''}`);
    if (forms) reasons.push(`${forms} formula${forms > 1 ? 's' : ''}`);
    if (cues) reasons.push('marked as important in the text');
    if (wc >= 150) reasons.push('long, detailed section');
    const score = defs * 2 + forms * 2 + cues * 3 + Math.min(wc / 150, 2);
    if (reasons.length) important.push({ heading: b.heading, score: Math.round(score * 10) / 10, reasons });
  }
  important.sort((a, b) => b.score - a.score);

  return {
    version: KNOWLEDGE_VERSION,
    analyzedAt: new Date().toISOString(),
    textFingerprint: fingerprint(full),
    readable: true,
    wordCount,
    sectionCount: blocks.length,
    topics: topics.slice(0, 40),
    concepts,
    definitions: definitions.slice(0, 40),
    formulas: formulas.slice(0, 40),
    explanations: explanations.slice(0, 30),
    relationships: rels.slice(0, 60),
    importantSections: important.slice(0, 8),
    notes,
  };
}

/** Reuses stored knowledge while the text is unchanged; analyses again when it changed. */
export function ensureMaterialKnowledge(material: StudyMaterial): MaterialKnowledge {
  const { full } = getBlocks(material);
  const existing = material.knowledge;
  if (existing && existing.version === KNOWLEDGE_VERSION && existing.textFingerprint === fingerprint(full)) {
    return existing;
  }
  return analyzeMaterial(material);
}

export interface CourseKnowledge {
  courseCode: string;
  materialsAnalysed: number;
  materialsUnreadable: number;
  topics: string[];
  definitions: Array<MaterialDefinition & { material: string }>;
  formulas: Array<MaterialFormula & { material: string }>;
  importantSections: Array<{ material: string; heading: string; reasons: string[] }>;
}

/** What the platform understands from a course's published materials, for the intelligence system. */
export function summarizeCourseKnowledge(
  materials: readonly StudyMaterial[],
  courseCode: string,
  schoolId?: string
): CourseKnowledge {
  const code = courseCode.trim().toUpperCase();
  const own = materials.filter(
    (m) =>
      m.courseCode.trim().toUpperCase() === code &&
      (m.status ?? 'published') === 'published' &&
      (!schoolId || m.schoolId === schoolId)
  );
  const out: CourseKnowledge = {
    courseCode: code,
    materialsAnalysed: 0,
    materialsUnreadable: 0,
    topics: [],
    definitions: [],
    formulas: [],
    importantSections: [],
  };
  const seen = new Set<string>();
  for (const m of own) {
    const k = m.knowledge ?? ensureMaterialKnowledge(m);
    if (!k.readable) {
      out.materialsUnreadable += 1;
      continue;
    }
    out.materialsAnalysed += 1;
    for (const t of k.topics) if (!seen.has(t.name.toLowerCase())) { seen.add(t.name.toLowerCase()); out.topics.push(t.name); }
    out.definitions.push(...k.definitions.map((d) => ({ ...d, material: m.title })));
    out.formulas.push(...k.formulas.map((f) => ({ ...f, material: m.title })));
    out.importantSections.push(...k.importantSections.map((s) => ({ material: m.title, heading: s.heading, reasons: s.reasons })));
  }
  return out;
}
