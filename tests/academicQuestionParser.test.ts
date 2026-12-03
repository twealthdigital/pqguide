import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseAcademicExamStructure } from '../src/services/intelligence/academicQuestionParser.ts';
import type { ExtractedPageContent } from '../src/core/types.ts';

describe('Academic question parser', () => {

  test('6. Academic Question Parser handles 2-col MCQs, subquestions, cross-page continuation, duplicates & consistency checks', async () => {
    const pages: ExtractedPageContent[] = [
      {
        pageNumber: 1,
        text: [
          'ADEKUNLE AJASIN UNIVERSITY',
          'CSC 304: OPERATING SYSTEMS EXAMINATION',
          'Instructions: Answer all questions in Section A and any two in Section B.',
          'SECTION A',
          '1. Which scheduling algorithm suffers from convoy effect? [5 marks]',
          'A. Round Robin   B. First Come First Served',
          'C. Shortest Job First   D. Priority Queue',
          '2. Explain deadlock conditions in operating systems [15 marks]:',
          '(a) Define mutual exclusion and hold-and-wait.',
        ].join('\n'),
        wordCount: 70,
        ocrApplied: false,
        ocrConfidence: null,
        diagrams: [{ id: 'fig-1-1', pageNumber: 1, caption: 'Diagram of deadlock cycle', kind: 'diagram' }],
        tables: [],
        formulas: [{ id: 'fml-1-1', pageNumber: 1, rawText: 'T = W + B', latex: 'T = W + B', displayMode: false }],
        warnings: [],
      },
      {
        pageNumber: 2,
        text: [
          '(b) Compare banker algorithm against resource allocation graph diagrams.',
          '4. Which scheduling algorithm suffers from convoy effect? Explain.',
          'A. Round Robin   B. First Come First Served   D. Priority Queue',
        ].join('\n'),
        wordCount: 38,
        ocrApplied: false,
        ocrConfidence: null,
        diagrams: [],
        tables: [{ id: 'tbl-2-1', pageNumber: 2, headers: ['Process', 'Burst'], rows: [['P1', '4ms']] }],
        formulas: [],
        warnings: [],
      },
    ];

    const report = parseAcademicExamStructure({ pages, fileName: 'CSC304_exam.pdf' });

    assert.ok(report.instructions.length >= 1);
    assert.ok(report.sections.includes('SECTION A'));
    assert.equal(report.totalDetectedQuestions, 3); // Q1, Q2 (with cross-page (b)), Q4 (missing Q3!)

    const q1 = report.questions.find((q) => q.questionNumber === '1')!;
    assert.equal(q1.options.length, 4);
    assert.equal(q1.options[1]?.text, 'First Come First Served');
    assert.equal(q1.marks, '5 marks');

    const q2 = report.questions.find((q) => q.questionNumber === '2')!;
    assert.equal(q2.isContinuedAcrossPages, true);
    assert.deepEqual(q2.pageNumbers, [1, 2]);
    assert.equal(q2.subquestions.length, 2);
    assert.equal(q2.subquestions[0]?.parentQuestionNumber, '2');
    assert.equal(q2.subquestions[1]?.label, '(b)');
    assert.ok(q2.diagramIds.includes('fig-1-1'));

    assert.ok(report.missingQuestionNumbers.includes(3), 'Missing Q3 between Q2 and Q4 must be caught');
    assert.ok(
      report.incompleteQuestions.some((iq) => iq.questionNumber === '4'),
      'Q4 missing option C (A, B, D) must be caught'
    );

    // Duplicate questions are reported by the parser itself
    const dupReport = parseAcademicExamStructure({
      fileName: 'CSC304_dup.txt',
      pages: [
        {
          pageNumber: 1,
          text: [
            'CSC 304 EXAMINATION',
            '1. Explain how virtual memory page replacement works using LRU.',
            '2. Explain how virtual memory page replacement works using LRU.',
          ].join('\n'),
          wordCount: 18,
          ocrApplied: false,
          ocrConfidence: null,
          diagrams: [],
          tables: [],
          formulas: [],
          warnings: [],
        },
      ],
    });
    assert.equal(dupReport.duplicateQuestions.length, 1);

    // Verify combined "1(a) ... / 1(b) ..." prefixes group under a single Question 1 without duplicates
    const combinedReport = parseAcademicExamStructure({
      fileName: 'combined_subq.png',
      pages: [
        {
          pageNumber: 1,
          text: [
            'SECTION B',
            '1(a) Define specific heat capacity. [2 marks]',
            '1(b) Calculate the heat required to raise 2 kg of water by 10 K. [4 marks]',
            '1(c)(i) State one assumption made.',
          ].join('\n'),
          wordCount: 30,
          ocrApplied: true,
          ocrConfidence: 90,
          diagrams: [],
          tables: [],
          formulas: [],
          warnings: [],
        },
      ],
    });
    assert.equal(combinedReport.totalDetectedQuestions, 1);
    assert.equal(combinedReport.questions[0]?.questionNumber, '1');
    assert.equal(combinedReport.questions[0]?.subquestions.length, 3);
    assert.deepEqual(
      combinedReport.questions[0]?.subquestions.map((s) => s.label),
      ['(a)', '(b)', '(c)(i)']
    );

    const mixedHierarchy = parseAcademicExamStructure({
      fileName: 'mixed_hierarchy.png',
      pages: [
        {
          pageNumber: 1,
          text: [
            '1. First main question.',
            '   (a) First alpha subquestion.',
            '   (b) Second alpha subquestion.',
            '2. Second main question.',
            '   (i) First roman subquestion.',
            '   (ii) Second roman subquestion.',
            '3a. Attached alpha subquestion.',
            '3b) Second attached alpha subquestion.',
          ].join('\n'),
          wordCount: 40,
          ocrApplied: false,
          ocrConfidence: null,
          diagrams: [],
          tables: [],
          formulas: [],
          warnings: [],
        },
      ],
    });
    assert.equal(mixedHierarchy.totalDetectedQuestions, 3);
    assert.deepEqual(
      mixedHierarchy.questions.map((q) => q.questionNumber),
      ['1', '2', '3']
    );
    assert.deepEqual(
      mixedHierarchy.questions[0]?.subquestions.map((s) => s.label),
      ['(a)', '(b)']
    );
    assert.deepEqual(
      mixedHierarchy.questions[1]?.subquestions.map((s) => s.label),
      ['(i)', '(ii)']
    );
    assert.deepEqual(
      mixedHierarchy.questions[2]?.subquestions.map((s) => s.label),
      ['(a)', '(b)']
    );
  });
});

