import type { AcademicDocCategory, DetailedAcademicCategory } from '../../core/types';

/** Display labels and the library category each detailed category belongs to. */
export const CATEGORY_META: Record<
  DetailedAcademicCategory,
  { label: string; legacy: AcademicDocCategory }
> = {
  past_question: { label: 'Past Question', legacy: 'past_question' },
  examination_paper: { label: 'Examination Paper', legacy: 'past_question' },
  answer_sheet: { label: 'Answer Sheet / OMR', legacy: 'past_question' },
  lecture_note: { label: 'Lecture Note', legacy: 'lecture_note' },
  course_material: { label: 'Course Material', legacy: 'study_material' },
  handout: { label: 'Handout', legacy: 'study_material' },
  assignment: { label: 'Assignment / Problem Set', legacy: 'study_material' },
  study_guide: { label: 'Study Guide / Revision', legacy: 'study_material' },
  academic_timetable: { label: 'Academic Timetable', legacy: 'reference' },
  other_academic_document: { label: 'Other Academic Document', legacy: 'reference' },
};

export function mapDetailedToLegacyCategory(
  detailed: DetailedAcademicCategory,
  hasRichDiagrams?: boolean
): AcademicDocCategory {
  if (detailed === 'other_academic_document' && hasRichDiagrams) return 'lab_diagram';
  return CATEGORY_META[detailed].legacy;
}
