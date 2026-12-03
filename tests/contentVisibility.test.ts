import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  filterVisibleDocuments,
  filterVisibleMaterials,
  isVisibleToScope,
  normalizeDepartment,
  studentScopeFor,
} from '../src/core/contentVisibility.ts';
import type { PastQuestionDoc, StudyMaterial } from '../src/core/types.ts';

const scope = { schoolId: 'sch-aaua', department: 'Computer Science', level: '300L' };
const doc = (o: Record<string, unknown>) =>
  ({ id: 'd', schoolId: 'sch-aaua', department: 'Computer Science', level: '300L', ...o }) as unknown as PastQuestionDoc;
const mat = (o: Record<string, unknown>) =>
  ({ id: 'm', schoolId: 'sch-aaua', department: 'Computer Science', level: '300L', ...o }) as unknown as StudyMaterial;

describe('student content visibility', () => {
  test('own school, department and level is visible', () => {
    assert.equal(isVisibleToScope(doc({}), scope), true);
  });
  test('another university never mixes in', () => {
    assert.equal(isVisibleToScope(doc({ schoolId: 'sch-other' }), scope), false);
  });
  test('an item with no school is hidden from students', () => {
    assert.equal(isVisibleToScope(mat({ schoolId: undefined }), scope), false);
  });
  test('another department is hidden', () => {
    assert.equal(isVisibleToScope(doc({ department: 'Physics' }), scope), false);
  });
  test('another level is hidden', () => {
    assert.equal(isVisibleToScope(doc({ level: '100L' }), scope), false);
  });
  test('department wording and case differences still match', () => {
    assert.equal(normalizeDepartment('Department of Computer  Science'), 'computer science');
    assert.equal(isVisibleToScope(doc({ department: 'COMPUTER SCIENCE' }), scope), true);
    assert.equal(isVisibleToScope(doc({ department: 'Dept. of Computer Science' }), scope), true);
  });
  test('an item naming no department is school-wide', () => {
    assert.equal(isVisibleToScope(mat({ department: undefined }), scope), true);
  });
  test('a student with no recorded level or department is not restricted on them', () => {
    const loose = { schoolId: 'sch-aaua' };
    assert.equal(isVisibleToScope(doc({ department: 'Physics', level: '100L' }), loose), true);
    assert.equal(isVisibleToScope(doc({ schoolId: 'sch-other' }), loose), false);
  });
  test('filters keep only matching documents and materials', () => {
    const docs = [doc({ id: '1' }), doc({ id: '2', schoolId: 'x' }), doc({ id: '3', department: 'Law' })];
    assert.deepEqual(filterVisibleDocuments(docs, scope).map((d) => d.id), ['1']);
    const mats = [mat({ id: 'a' }), mat({ id: 'b', level: '200L' })];
    assert.deepEqual(filterVisibleMaterials(mats, scope).map((m) => m.id), ['a']);
  });
  test('only real students are scoped; admins see everything', () => {
    const user = { assignedSchoolId: 'sch-aaua', department: 'Computer Science', level: '300L' as const };
    assert.deepEqual(studentScopeFor({ ...user, role: 'student' }), scope);
    assert.equal(studentScopeFor({ ...user, role: 'school_admin' }), null);
    assert.equal(studentScopeFor({ ...user, role: 'super_admin' }), null);
    assert.equal(studentScopeFor(null), null);
    const all = [doc({ schoolId: 'x' })];
    assert.equal(filterVisibleDocuments(all, null).length, 1);
  });
  test('student scope falls back to the selected school when none is assigned', () => {
    assert.equal(
      studentScopeFor({ role: 'student', department: 'Law', level: '100L' }, 'sch-fb')?.schoolId,
      'sch-fb'
    );
  });
});
