import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  ALL_COURSES,
  buildExam,
  countQuestionsFor,
  listExamCourses,
  suggestTopicsForCourse,
  type ExamType,
} from '../src/core/mockExam.ts';
import type { PastQuestionDoc } from '../src/core/types.ts';

/**
 * Step 9: the academic intelligence (exam generation, topic suggestions,
 * course listing, document processing) must run automatically and must not
 * depend on, import, or sit behind the super admin chat layer.
 */

const ROOT = new URL('..', import.meta.url).pathname;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

const rel = (f: string) => relative(ROOT, f).replace(/\\/g, '/');

// The only src files allowed to know about the conversational AI.
const CHAT_SRC_ALLOWED = new Set([
  'src/features/admin/super-admin/SuperAdminAiTab.tsx',
  'src/features/admin/super-admin/aiActions.ts',
  'src/features/admin/super-admin/platformSnapshot.ts',
  'src/features/admin/super-admin/platformAnalysis.ts',
  'src/core/platformKnowledge.ts',
  'src/screens/SuperAdminScreen.tsx',
  'src/components/ui/NavigationShell.tsx',
  'src/core/types.ts',
  'src/core/permissions.ts',
  'src/core/auditMeta.ts',
]);

// The only server files allowed to reference the chat/access modules.
const CHAT_SERVER_ALLOWED = new Set([
  'server/aiChat.ts',
  'server/aiAccess.ts',
  'server.ts',
]);

const CHAT_IMPORT = /from\s+['"][^'"]*\/(aiChat|aiAccess|aiActions|platformKnowledge|platformSnapshot|platformAnalysis|SuperAdminAiTab)(\.[a-z]+)?['"]/;

describe('Step 9: academic AI is independent of chat', () => {
  test('no student-facing or academic src file calls the chat API', () => {
    const offenders = walk(join(ROOT, 'src'))
      .map(rel)
      .filter((f) => !CHAT_SRC_ALLOWED.has(f))
      .filter((f) => /\/api\/ai\b/.test(readFileSync(join(ROOT, f), 'utf8')));
    assert.deepEqual(offenders, []);
  });

  test('academic src modules never import chat, snapshot or super admin AI modules', () => {
    const offenders = walk(join(ROOT, 'src'))
      .map(rel)
      .filter((f) => !f.startsWith('src/features/admin/super-admin/'))
      .filter((f) => !CHAT_SRC_ALLOWED.has(f))
      .filter((f) => CHAT_IMPORT.test(readFileSync(join(ROOT, f), 'utf8')));
    assert.deepEqual(offenders, []);
  });

  test('exam, search and intelligence code imports nothing from the chat layer', () => {
    const files = [
      'src/core/mockExam.ts',
      ...walk(join(ROOT, 'src/services')).map(rel),
    ];
    for (const f of files) {
      const text = readFileSync(join(ROOT, f), 'utf8');
      assert.doesNotMatch(text, CHAT_IMPORT, f);
      assert.doesNotMatch(text, /requireSuperAdminForAi|authorizeAiChatRequest/, f);
    }
  });

  test('server document and repo services do not reference the chat modules', () => {
    const offenders = walk(join(ROOT, 'server'))
      .map(rel)
      .filter((f) => !CHAT_SERVER_ALLOWED.has(f))
      .filter((f) => /aiChat|aiAccess|requireSuperAdminForAi/.test(readFileSync(join(ROOT, f), 'utf8')));
    assert.deepEqual(offenders, []);
  });

  test('document routes are not mounted behind the chat guard or under /api/ai', () => {
    const server = readFileSync(join(ROOT, 'server.ts'), 'utf8');
    const docLines = server.split('\n').filter((l) => l.includes('/api/documents/'));
    assert.ok(docLines.length > 0);
    for (const l of docLines) assert.doesNotMatch(l, /Ai|ai[A-Z]/);
    assert.doesNotMatch(server, /\/api\/ai\/(generate|search|exam|topics|materials)/);
  });

  test('every /api/ai route is a conversational one, nothing academic lives there', () => {
    const files = readdirSync(join(ROOT, 'api/ai')).sort();
    assert.deepEqual(files, ['[...path].ts', 'access.ts', 'chat.ts']);
  });
});

const doc = (over: Partial<PastQuestionDoc>): PastQuestionDoc =>
  ({
    id: 'd1',
    schoolId: 's1',
    schoolCode: 'AAUA',
    courseCode: 'GST101',
    courseTitle: 'Use of English',
    department: 'General',
    faculty: 'General',
    level: '100',
    session: '2022/2023',
    year: 2023,
    semester: 'first',
    sourceType: 'manual',
    originalFileName: 'x.pdf',
    extractedText: '',
    questions: [
      'Explain the concept of concord and give two examples of subject-verb agreement.',
      'Describe how skimming differs from scanning when reading a long passage.',
      'Discuss the structure of a formal letter and state its main parts.',
      'Summarise the importance of the Dewey Decimal System in a library.',
      'State two advantages of cloud storage for students and explain each.',
    ],
    uploadedBy: 'admin',
    uploadedAt: new Date().toISOString(),
    viewsCount: 0,
    status: 'published',
    ...over,
  }) as unknown as PastQuestionDoc;

describe('Step 9: academic functions run with no chat, session or network', () => {
  test('exam building works for every type with fetch disabled', () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('network must not be used by academic generation');
    }) as typeof fetch;
    try {
      const docs = [doc({}), doc({ id: 'd2', session: '2023/2024', year: 2024 })];
      for (const examType of ['obj', 'theory', 'boolean', 'cbt'] as ExamType[]) {
        const exam = buildExam(docs, {
          examType,
          courseCode: ALL_COURSES,
          questionCount: 5,
          minutes: 20,
          focus: '',
        });
        assert.equal(exam.examType, examType);
        assert.ok(exam.questions.length > 0, `${examType} produced no questions`);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('course listing, counts and topic suggestions need only stored records', () => {
    const docs = [doc({})];
    const courses = listExamCourses(docs);
    assert.ok(courses.some((c) => c.code === 'GST101'));
    assert.equal(countQuestionsFor(docs, 'GST101'), 5);
    assert.ok(suggestTopicsForCourse(docs, [], ALL_COURSES).length > 0);
  });

  test('student role has no ai permission, so removing chat cannot affect academics', () => {
    const perms = readFileSync(join(ROOT, 'src/core/permissions.ts'), 'utf8');
    const student = perms.slice(perms.indexOf('student: new Set'), perms.indexOf('school_admin: new Set'));
    assert.doesNotMatch(student, /ai:chat/);
  });
});
