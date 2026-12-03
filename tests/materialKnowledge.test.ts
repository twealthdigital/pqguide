import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  analyzeMaterial,
  ensureMaterialKnowledge,
  summarizeCourseKnowledge,
} from '../src/services/intelligence/materialKnowledge.ts';
import type { StudyMaterial } from '../src/core/types.ts';

const NOTES = `CHAPTER 1 INTEGRATION

1.1 Basic Integration
Integration is defined as the reverse process of differentiation. It is important to remember the constant of integration.
Power rule: ∫ x^n dx = x^(n+1)/(n+1) + C
For example, the integral of x^2 is x^3/3 + C because we raise the power by one and divide by it.
Integration is used to find areas under curves, and the definite integral gives the area between two limits.

1.2 Integration by Parts
Integration by parts is a method for integrating a product of two functions. Recall that integration reverses differentiation, so this method builds on the product rule.
Formula: ∫ u dv = uv - ∫ v du
Therefore we choose u as the function that becomes simpler when differentiated. The integral of a product is solved with integration by parts.
For instance, to integrate x e^x we let u = x and dv = e^x dx.

CHAPTER 2 DIFFERENTIATION

The derivative refers to the rate of change of a function with respect to a variable.
Product rule: d(uv)/dx = u dv/dx + v du/dx
Integration by parts uses the product rule, and the derivative of a product is not the product of derivatives.`;

const mat = (o: Partial<StudyMaterial>): StudyMaterial =>
  ({ id: 'm1', title: 'MTH 201 Notes', courseCode: 'MTH 201', courseTitle: 'Calculus', level: '200L', schoolId: 's1', sections: [], readMinutes: 5, summary: '', ...o }) as StudyMaterial;

describe('material knowledge', () => {
  const k = analyzeMaterial(mat({ extractedText: NOTES }));

  test('is readable and finds topics with their hierarchy', () => {
    assert.equal(k.readable, true);
    const names = k.topics.map((t) => t.name);
    assert.ok(names.includes('Integration by Parts'));
    assert.ok(names.includes('DIFFERENTIATION'));
    assert.equal(k.topics.find((t) => t.name === 'Integration by Parts')?.parent, 'INTEGRATION');
  });
  test('extracts definitions with their section', () => {
    const d = k.definitions.find((x) => x.term.toLowerCase() === 'integration');
    assert.ok(d && /reverse process of differentiation/.test(d.definition));
    assert.equal(d?.section, 'Basic Integration');
    assert.ok(k.definitions.some((x) => x.term.toLowerCase() === 'derivative'));
  });
  test('extracts formulas, with names where given', () => {
    assert.ok(k.formulas.some((f) => f.name === 'Power rule' && f.expression.includes('∫')));
    assert.ok(k.formulas.some((f) => f.name === 'Formula' && f.section === 'Integration by Parts'));
    assert.ok(k.formulas.some((f) => f.name === 'Product rule'));
  });
  test('extracts explanations and examples', () => {
    assert.ok(k.explanations.some((e) => e.kind === 'example'));
    assert.ok(k.explanations.some((e) => e.kind === 'reason'));
  });
  test('identifies key concepts, defined terms first', () => {
    const terms = k.concepts.map((c) => c.term);
    assert.ok(terms.includes('integration'));
    assert.equal(k.concepts.find((c) => c.term === 'integration')?.defined, true);
  });
  test('links related topics with evidence', () => {
    assert.ok(k.relationships.some((r) => r.type === 'part_of' && r.from === 'Integration by Parts' && r.to === 'INTEGRATION'));
    assert.ok(k.relationships.some((r) => r.type === 'defined_in' && r.to === 'Basic Integration'));
    assert.ok(k.relationships.some((r) => r.type === 'uses_formula'));
    const link = k.relationships.find((r) => r.from === 'DIFFERENTIATION' && r.to === 'Integration by Parts');
    assert.ok(link && /product rule/.test(link.evidence ?? ''));
    assert.ok(k.relationships.every((r) => r.from !== r.to));
  });
  test('ranks sections that hold definitions, formulas and emphasis', () => {
    assert.ok(k.importantSections.length > 0);
    assert.ok(k.importantSections[0].reasons.length > 0);
    assert.equal(k.importantSections[0].heading, 'Basic Integration');
  });
  test('reads structured sections as well as raw text', () => {
    const s = analyzeMaterial(
      mat({
        sections: [
          { heading: 'Limits', paragraphs: [NOTES.slice(0, 900)], points: ['A limit is the value a function approaches as the input approaches a point'] },
        ],
      })
    );
    assert.equal(s.readable, true);
    assert.equal(s.topics[0].name, 'Limits');
  });
  test('does not invent anything for unreadable material', () => {
    const e = analyzeMaterial(mat({ extractedText: 'scan page 1' }));
    assert.equal(e.readable, false);
    assert.equal(e.topics.length + e.definitions.length + e.formulas.length + e.concepts.length, 0);
    assert.ok(e.notes[0].includes('Nothing was inferred'));
  });
  test('prose with no headings still yields evidence-based topics and a note', () => {
    const prose = 'Scheduling decides which process runs next. '.repeat(12) + 'Round robin scheduling gives each process a fixed time slice. '.repeat(4);
    const p = analyzeMaterial(mat({ extractedText: prose }));
    assert.equal(p.readable, true);
    assert.ok(p.notes.some((n) => n.includes('No section headings')));
    assert.ok(p.topics.length > 0);
  });
  test('knowledge is reused while text is unchanged and refreshed when it changes', () => {
    const m = mat({ extractedText: NOTES });
    const first = ensureMaterialKnowledge(m);
    assert.equal(ensureMaterialKnowledge({ ...m, knowledge: first }), first);
    const changed = ensureMaterialKnowledge({ ...m, knowledge: first, extractedText: NOTES + '\nMomentum is the product of mass and velocity in motion.' });
    assert.notEqual(changed, first);
  });
  test('course summary gathers published materials only', () => {
    const pub = mat({ extractedText: NOTES });
    const draft = mat({ id: 'm2', status: 'draft', extractedText: NOTES });
    const other = mat({ id: 'm3', courseCode: 'PHY 101', extractedText: NOTES });
    const bad = mat({ id: 'm4', extractedText: 'tiny' });
    const sum = summarizeCourseKnowledge([pub, draft, other, bad], 'mth 201', 's1');
    assert.equal(sum.materialsAnalysed, 1);
    assert.equal(sum.materialsUnreadable, 1);
    assert.ok(sum.definitions.length > 0 && sum.definitions[0].material === 'MTH 201 Notes');
  });
});
