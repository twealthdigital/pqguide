import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Eye,
  FileText,
  Loader2,
  Pencil,
  ShieldAlert,
  Trash2,
  UploadCloud,
  XCircle,
} from 'lucide-react';
import type {
  AcademicDocCategory,
  AcademicDocumentRecord,
  AuthenticatedUser,
  DocumentPublishOptions,
  SemesterType,
  StudentLevel,
} from '../core/types';
import { isRestrictedAccount } from '../core/permissions';
import { archiveRepository } from '../services/archiveRepository';
import { useArchiveStore } from '../hooks/useArchiveStore';
import { MAX_UPLOAD_BATCH_FILES } from '../services/intelligence/fileSecurity';
import { downloadOriginalDocumentFile } from '../services/intelligence/storageAdapter';
import { fileToBytes, intakeCleanDocument } from '../services/intake/documentIntake';
import { DetailDialog, SectionHeadingBar, SurfaceCard, TactileButton } from '../components/ui';

interface DocumentUploadScreenProps {
  currentUser: AuthenticatedUser;
  /** A Super Admin previewing the School Admin workspace sees what a School Admin sees. */
  asSchoolAdmin?: boolean;
}

interface UploadForm {
  category: AcademicDocCategory;
  courseCode: string;
  courseTitle: string;
  level: StudentLevel;
  semester: SemesterType;
  session: string;
}

interface UploadOutcome {
  id: string;
  fileName: string;
  ok: boolean;
  message: string;
}

const CATEGORY_LABELS: Record<AcademicDocCategory, string> = {
  past_question: 'Past question',
  study_material: 'Study material',
  lecture_note: 'Lecture note',
  lab_diagram: 'Lab diagram',
  reference: 'Reference',
};

const LEVEL_OPTIONS: StudentLevel[] = ['100L', '200L', '300L', '400L', '500L'];
const SEMESTER_OPTIONS: SemesterType[] = ['First Semester', 'Second Semester'];

const DESTINATION_OPTIONS: Array<{ value: DocumentPublishOptions['destination']; label: string }> = [
  { value: 'auto', label: 'Auto-detect' },
  { value: 'past_question', label: 'Past Questions' },
  { value: 'study_material', label: 'Materials' },
];

const NOTIFY_OPTIONS: Array<{ value: DocumentPublishOptions['notify']; label: string }> = [
  { value: 'students', label: 'Students' },
  { value: 'school_admins', label: 'School Admins' },
  { value: 'both', label: 'Both' },
  { value: 'none', label: 'No alert' },
];

const EMPTY_FORM: UploadForm = {
  category: 'past_question',
  courseCode: '',
  courseTitle: '',
  level: '100L',
  semester: 'First Semester',
  session: '',
};

function destinationLabel(d?: string): string {
  return d === 'past_question' ? 'Past Questions' : d === 'study_material' ? 'Materials' : 'the student side';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function uploadStatus(
  record: AcademicDocumentRecord,
  isSuperAdmin = true
): { label: string; note: string; toneClass: string } {
  // School admins only ever see Pending until the Super Admin publishes, or explicitly
  // declines / asks for a new copy.
  const decidedBySuperAdmin =
    Boolean(record.reviewerId) &&
    (record.publicationStatus === 'rejected' || record.publicationStatus === 'resubmission_requested');
  if (!isSuperAdmin && record.publicationStatus !== 'published' && !decidedBySuperAdmin) {
    return {
      label: 'Pending',
      note: 'Waiting for the Super Admin.',
      toneClass: 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A]',
    };
  }
  if (record.publicationStatus === 'published') {
    return { label: 'Published', note: 'Live and available.', toneClass: 'bg-[#DCFCE7] text-[#15803D] border-[#86EFAC]' };
  }
  if (record.publicationStatus === 'rejected') {
    return {
      label: 'Declined',
      note: record.rejectionReason || 'This document was declined.',
      toneClass: 'bg-[#FEE2E2] text-[#B91C1C] border-[#FECACA]',
    };
  }
  if (record.publicationStatus === 'resubmission_requested') {
    return {
      label: 'Resubmit',
      note: record.rejectionReason || 'A new copy is needed.',
      toneClass: 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A]',
    };
  }
  if (record.publicationStatus === 'flagged' || record.decision !== 'auto_approved') {
    return {
      label: 'Needs attention',
      note: record.duplicateOfDocId
        ? 'This file matches a document that is already uploaded.'
        : 'This document needs a look before it can be published.',
      toneClass: 'bg-[#FEF3C7] text-[#92400E] border-[#FDE68A]',
    };
  }
  return {
    label: 'Uploaded',
    note: 'Waiting for the Super Admin to publish.',
    toneClass: 'bg-[#DCFCE7] text-[#15803D] border-[#86EFAC]',
  };
}

export const DocumentUploadScreen: React.FC<DocumentUploadScreenProps> = ({
  currentUser,
  asSchoolAdmin = false,
}) => {
  const store = useArchiveStore();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

  const isSuperAdmin = currentUser.role === 'super_admin' && !asSchoolAdmin;
  const schoolId =
    currentUser.assignedSchoolId || store.selectedSchoolId || store.schools[0]?.id || 'sch-aaua';
  const restricted = isRestrictedAccount(currentUser);

  const [form, setForm] = useState<UploadForm>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<UploadOutcome[]>([]);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [previewRecord, setPreviewRecord] = useState<AcademicDocumentRecord | null>(null);
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [publishOptions, setPublishOptions] = useState<DocumentPublishOptions>({
    destination: 'auto',
    notify: 'students',
  });
  const [replaceTargetId, setReplaceTargetId] = useState<string | null>(null);
  const [editingDoc, setEditingDoc] = useState<AcademicDocumentRecord | null>(null);
  const [editForm, setEditForm] = useState({
    title: '',
    courseCode: '',
    courseTitle: '',
    level: '100L' as StudentLevel,
    session: '',
    semester: 'First Semester' as SemesterType,
    category: 'past_question' as AcademicDocCategory,
  });

  // Failed uploads are reported to the Super Admin only (never to the uploader).
  const reportFailure = (fileName: string, reason: string) => {
    try {
      archiveRepository.reportUploadFailure(currentUser, { fileName, reason });
    } catch {
      /* reporting must never break the upload screen */
    }
  };

  const formProblem = (): string | null => {
    if (!form.courseCode.trim()) return 'Enter the course code before choosing a file.';
    if (!/^\d{4}\/\d{4}$/.test(form.session.trim())) return 'Enter the session as 2023/2024.';
    return null;
  };

  const uploadFiles = async (fileList: FileList | File[], replaceDocId?: string) => {
    const files = Array.from(fileList);
    if (files.length === 0 || busy) return;
    setBannerError(null);
    setNotice(null);

    // Refuse before any file is read or stored.
    const authority = archiveRepository.checkUploadAuthority(currentUser, 'academic_document');
    if (!authority.ok) {
      setBannerError(authority.reason);
      return;
    }

    if (files.length > MAX_UPLOAD_BATCH_FILES) {
      setBannerError(`Please select up to ${MAX_UPLOAD_BATCH_FILES} files at a time.`);
      return;
    }
    if (replaceDocId && files.length !== 1) {
      setBannerError('Choose one file to update this document.');
      return;
    }

    const replacing = replaceDocId
      ? store.academicDocuments.find((d) => d.id === replaceDocId)
      : undefined;
    if (replaceDocId && !replacing) {
      setBannerError('The document you are updating no longer exists.');
      return;
    }
    if (!replacing) {
      const problem = formProblem();
      if (problem) {
        setBannerError(problem);
        return;
      }
    }

    setBusy(true);
    const results: UploadOutcome[] = [];
    for (const file of files) {
      const id = `adoc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        if (file.size === 0) throw new Error('File has 0 bytes.');
        const bytes = await fileToBytes(file);
        const intake = await intakeCleanDocument(file, bytes, id);
        if (!intake.ok) throw new Error(intake.error);
        const r = intake.result;
        const baseTitle = r.fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();

        archiveRepository.submitAcademicDocument(currentUser, {
          id,
          title: replacing?.title ?? baseTitle,
          courseCode: replacing?.courseCode ?? form.courseCode,
          courseTitle: replacing?.courseTitle ?? (form.courseTitle.trim() || baseTitle),
          level: replacing?.level ?? form.level,
          schoolId,
          session: replacing?.session ?? form.session,
          semester: replacing?.semester ?? form.semester,
          category: replacing?.category ?? form.category,
          originalFileName: r.fileName,
          mimeType: r.mimeType,
          detectedFormat: r.detectedFormat,
          fileSizeBytes: r.fileSizeBytes,
          sha256: r.sha256,
          originalFileRef: r.originalStorageRef,
          pageCount: r.pageCount,
          extractedText: r.extractedText,
          summary: '',
          headings: [],
          decision: 'auto_approved',
          riskLevel: 'low',
          replaceDocId,
        });
        results.push({
          id,
          fileName: r.fileName,
          ok: true,
          message: r.notes[0] ?? 'Uploaded. Waiting for the Super Admin to publish.',
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'The upload could not be completed.';
        reportFailure(file.name, reason);
        results.push({ id, fileName: file.name, ok: false, message: reason });
      }
    }
    setOutcomes((prev) => [...results, ...prev].slice(0, 20));
    setBusy(false);
  };

  const uploads = useMemo(() => {
    const all = store.academicDocuments ?? [];
    return all
      .filter((d) =>
        isSuperAdmin
          ? true
          : currentUser.assignedSchoolId
            ? d.schoolId === currentUser.assignedSchoolId
            : d.submittedById === currentUser.id
      )
      .slice()
      .sort((x, y) => (y.submittedAt > x.submittedAt ? 1 : -1));
  }, [store.academicDocuments, isSuperAdmin, currentUser.assignedSchoolId, currentUser.id]);

  const runAction = (fn: () => string | void, success: string) => {
    setBannerError(null);
    setNotice(null);
    try {
      setNotice(fn() || success);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'That action could not be completed.');
    }
  };

  const handlePublish = (doc: AcademicDocumentRecord) =>
    runAction(() => {
      const published = archiveRepository.reviewSubmittedDocument(currentUser, doc.id, 'approve', {
        publish: publishOptions,
      });
      return `"${doc.title}" published to ${destinationLabel(published.publishedTo)}.`;
    }, `"${doc.title}" published.`);

  const handleDecline = (doc: AcademicDocumentRecord) =>
    runAction(() => {
      archiveRepository.reviewSubmittedDocument(currentUser, doc.id, 'reject', {
        rejectionReason: declineReason,
      });
      setDecliningId(null);
      setDeclineReason('');
    }, `"${doc.title}" declined and the uploader was notified.`);

  const handleDelete = (doc: AcademicDocumentRecord) =>
    runAction(() => {
      archiveRepository.deleteAcademicDocument(currentUser, doc.id);
      setConfirmDeleteId(null);
    }, `"${doc.title}" deleted.`);

  const openEdit = (doc: AcademicDocumentRecord) => {
    setEditForm({
      title: doc.title,
      courseCode: doc.courseCode,
      courseTitle: doc.courseTitle,
      level: doc.level,
      session: doc.session,
      semester: doc.semester,
      category: doc.category,
    });
    setEditingDoc(doc);
    setDecliningId(null);
    setConfirmDeleteId(null);
  };

  const handleSaveEdit = () => {
    if (!editingDoc) return;
    const doc = editingDoc;
    runAction(() => {
      archiveRepository.updateAcademicDocumentDetails(currentUser, doc.id, editForm);
      setEditingDoc(null);
      return isSuperAdmin
        ? `"${editForm.title}" updated${doc.submittedByRole === 'school_admin' ? '. Only its School Admin was alerted.' : '.'}`
        : `"${editForm.title}" updated. It is Pending until the Super Admin verifies it.`;
    }, 'Updated.');
  };

  const startReplace = (doc: AcademicDocumentRecord) => {
    setReplaceTargetId(doc.id);
    replaceInputRef.current?.click();
  };

  const openOriginal = async (
    doc: Pick<AcademicDocumentRecord, 'originalFileRef' | 'originalFileName' | 'mimeType'>
  ) => {
    const ok = await downloadOriginalDocumentFile({
      originalFileRefKey: doc.originalFileRef?.key,
      originalFileName: doc.originalFileName,
      mimeType: doc.mimeType,
    });
    if (!ok) setBannerError('The original file is not available on this device.');
  };

  const canManage = (doc: AcademicDocumentRecord) =>
    isSuperAdmin || doc.submittedById === currentUser.id;

  const inputClass =
    'mt-1 w-full min-h-[40px] rounded-xl bg-white border border-[#1A1B20]/10 px-3 text-sm text-[#1A1B20]';

  return (
    <div className="space-y-6 page-enter">
      <SurfaceCard tone="white" className="p-5">
        <h2 className="font-display text-base sm:text-lg font-bold text-[#1A1B20]">Upload documents</h2>
        <p className="mt-1 text-sm text-[#1A1B20]">
          Upload clean PDF, DOCX, text or image files. The original file is kept exactly as uploaded.
        </p>
      </SurfaceCard>

      {bannerError && (
        <div
          role="alert"
          className="rounded-2xl bg-[#FEF2F2] border border-[#FECACA] px-4 py-3 text-sm font-semibold text-[#B91C1C] flex items-center gap-2"
        >
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>{bannerError}</span>
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="rounded-2xl bg-[#F0FDF4] border border-[#BBF7D0] px-4 py-3 text-sm font-semibold text-[#15803D] flex items-center gap-2"
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <SurfaceCard tone="white" className="p-5 sm:p-6 space-y-4">
        <h3 className="font-display text-sm sm:text-base font-bold text-[#1A1B20]">Document details</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block text-sm font-semibold text-[#1A1B20]">
            Type
            <select
              value={form.category}
              onChange={(e) => setForm((p) => ({ ...p, category: e.target.value as AcademicDocCategory }))}
              className={inputClass}
            >
              {(Object.keys(CATEGORY_LABELS) as AcademicDocCategory[]).map((cat) => (
                <option key={cat} value={cat}>
                  {CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm font-semibold text-[#1A1B20]">
            Course code
            <input
              type="text"
              value={form.courseCode}
              onChange={(e) => setForm((p) => ({ ...p, courseCode: e.target.value }))}
              placeholder="GST 101"
              className={inputClass}
            />
          </label>
          <label className="block text-sm font-semibold text-[#1A1B20]">
            Course title
            <input
              type="text"
              value={form.courseTitle}
              onChange={(e) => setForm((p) => ({ ...p, courseTitle: e.target.value }))}
              placeholder="Use of English"
              className={inputClass}
            />
          </label>
          <label className="block text-sm font-semibold text-[#1A1B20]">
            Session
            <input
              type="text"
              value={form.session}
              onChange={(e) => setForm((p) => ({ ...p, session: e.target.value }))}
              placeholder="2023/2024"
              className={inputClass}
            />
          </label>
          <label className="block text-sm font-semibold text-[#1A1B20]">
            Level
            <select
              value={form.level}
              onChange={(e) => setForm((p) => ({ ...p, level: e.target.value as StudentLevel }))}
              className={inputClass}
            >
              {LEVEL_OPTIONS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm font-semibold text-[#1A1B20]">
            Semester
            <select
              value={form.semester}
              onChange={(e) => setForm((p) => ({ ...p, semester: e.target.value as SemesterType }))}
              className={inputClass}
            >
              {SEMESTER_OPTIONS.map((sem) => (
                <option key={sem} value={sem}>
                  {sem}
                </option>
              ))}
            </select>
          </label>
        </div>
      </SurfaceCard>

      {isSuperAdmin && (
        <SurfaceCard tone="white" className="p-5 space-y-4">
          <h3 className="font-display text-sm font-bold text-[#1A1B20]">Publish settings</h3>
          <div className="space-y-1.5">
            <p className="text-sm font-bold text-[#1A1B20]">Publish to</p>
            <div className="flex flex-wrap gap-2">
              {DESTINATION_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={publishOptions.destination === opt.value}
                  onClick={() => setPublishOptions((prev) => ({ ...prev, destination: opt.value }))}
                  className={`px-3.5 py-2 rounded-xl text-xs font-semibold cursor-pointer border ${
                    publishOptions.destination === opt.value
                      ? 'bg-[#1D1E23] text-white border-[#1D1E23]'
                      : 'bg-white text-[#1A1B20] border-[#1A1B20]/10'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-bold text-[#1A1B20]">Send alert to</p>
            <div className="flex flex-wrap gap-2">
              {NOTIFY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={publishOptions.notify === opt.value}
                  onClick={() => setPublishOptions((prev) => ({ ...prev, notify: opt.value }))}
                  className={`px-3.5 py-2 rounded-xl text-xs font-semibold cursor-pointer border ${
                    publishOptions.notify === opt.value
                      ? 'bg-[#1D1E23] text-white border-[#1D1E23]'
                      : 'bg-white text-[#1A1B20] border-[#1A1B20]/10'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </SurfaceCard>
      )}

      <input
        ref={replaceInputRef}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.webp,.docx,.txt,.md,.csv"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = replaceTargetId;
          e.target.value = '';
          setReplaceTargetId(null);
          if (file && target) void uploadFiles([file], target);
        }}
        className="hidden"
      />

      <SurfaceCard tone="white" className="p-5 sm:p-6">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.png,.jpg,.jpeg,.webp,.docx,.txt,.md,.csv"
          onChange={(e) => {
            if (e.target.files?.length) void uploadFiles(e.target.files);
            e.target.value = '';
          }}
          className="hidden"
        />
        <div className="rounded-2xl border-2 border-dashed border-[#1A1B20]/15 bg-[#F6F7F9] p-8 text-center">
          <div className="mx-auto h-14 w-14 rounded-2xl bg-[#1D1E23] text-white flex items-center justify-center mb-3">
            {busy ? <Loader2 className="w-6 h-6 animate-spin" /> : <UploadCloud className="w-6 h-6" />}
          </div>
          <h3 className="font-display text-base sm:text-lg font-bold text-[#1A1B20]">
            {busy ? 'Uploading' : 'Choose files'}
          </h3>
          <p className="text-sm text-[#1A1B20] mt-1">PDF, DOCX, TXT, PNG, JPG or WEBP, up to 15 MB each.</p>
          <div className="mt-5 flex justify-center">
            <TactileButton
              variant="dark"
              size="md"
              icon={<UploadCloud className="w-4 h-4" />}
              disabled={restricted || busy}
              onClick={() => {
                const problem = formProblem();
                if (problem) {
                  setBannerError(problem);
                  return;
                }
                fileInputRef.current?.click();
              }}
            >
              Choose files
            </TactileButton>
          </div>
        </div>

        {outcomes.length > 0 && (
          <ul className="mt-4 space-y-2">
            {outcomes.map((o) => (
              <li
                key={o.id}
                className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-sm ${
                  o.ok
                    ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#15803D]'
                    : 'bg-[#FEF2F2] border-[#FECACA] text-[#B91C1C]'
                }`}
              >
                {o.ok ? (
                  <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
                ) : (
                  <XCircle className="w-4 h-4 mt-0.5 shrink-0" />
                )}
                <span className="min-w-0 break-words">
                  <span className="font-semibold">{o.fileName}</span>. {o.message}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SurfaceCard>

      {uploads.length > 0 && (
        <SurfaceCard tone="white" className="p-5 space-y-4">
          <SectionHeadingBar
            title={isSuperAdmin ? `All uploads (${uploads.length})` : `Your uploads (${uploads.length})`}
            icon={<FileText className="w-4 h-4" />}
          />
          <div className="space-y-3">
            {uploads.map((doc) => {
              const status = uploadStatus(doc, isSuperAdmin);
              const canView = isSuperAdmin || status.label !== 'Pending';
              const isPublished = doc.publicationStatus === 'published';
              return (
                <div key={doc.id} className="rounded-2xl border border-[#1A1B20]/10 bg-[#F6F7F9] p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-[220px] flex-1">
                      <p className="font-display text-sm font-bold text-[#1A1B20] truncate">{doc.title}</p>
                      <p className="text-sm text-[#1A1B20] mt-0.5">
                        {doc.courseCode}, {doc.schoolCode}, {doc.session}, {doc.pageCount} page
                        {doc.pageCount === 1 ? '' : 's'}, {formatBytes(doc.fileSizeBytes)}
                        {isSuperAdmin ? `, by ${doc.submittedByName}` : ''}
                      </p>
                      <p className="text-sm text-[#1A1B20] mt-1">{status.note}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <span className={`rounded-lg border px-2.5 py-1 text-xs font-bold ${status.toneClass}`}>
                        {status.label}
                      </span>
                      {canView && (
                        <TactileButton
                          variant="light"
                          size="sm"
                          icon={<Eye className="w-3.5 h-3.5" />}
                          onClick={() => setPreviewRecord(doc)}
                        >
                          View
                        </TactileButton>
                      )}
                    </div>
                  </div>

                  {canManage(doc) && (
                    <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-[#1A1B20]/[0.07]">
                      {isSuperAdmin && !isPublished && (
                        <TactileButton
                          variant="dark"
                          size="sm"
                          icon={<CheckCircle2 className="w-3.5 h-3.5" />}
                          onClick={() => handlePublish(doc)}
                        >
                          {doc.publicationStatus === 'flagged' || doc.publicationStatus === 'rejected'
                            ? 'Force publish'
                            : 'Publish'}
                        </TactileButton>
                      )}
                      {isSuperAdmin && doc.publicationStatus !== 'rejected' && (
                        <TactileButton
                          variant="light"
                          size="sm"
                          icon={<XCircle className="w-3.5 h-3.5 text-[#B91C1C]" />}
                          onClick={() => {
                            setDecliningId(decliningId === doc.id ? null : doc.id);
                            setDeclineReason('');
                            setConfirmDeleteId(null);
                          }}
                        >
                          Decline
                        </TactileButton>
                      )}
                      <TactileButton
                        variant="light"
                        size="sm"
                        icon={<Pencil className="w-3.5 h-3.5" />}
                        onClick={() => openEdit(doc)}
                      >
                        Edit
                      </TactileButton>
                      <TactileButton
                        variant="light"
                        size="sm"
                        icon={<UploadCloud className="w-3.5 h-3.5" />}
                        disabled={restricted || busy}
                        onClick={() => startReplace(doc)}
                      >
                        Update
                      </TactileButton>
                      <TactileButton
                        variant="light"
                        size="sm"
                        icon={<Trash2 className="w-3.5 h-3.5 text-[#B91C1C]" />}
                        onClick={() => {
                          setConfirmDeleteId(confirmDeleteId === doc.id ? null : doc.id);
                          setDecliningId(null);
                        }}
                      >
                        Delete
                      </TactileButton>
                    </div>
                  )}

                  {isSuperAdmin && decliningId === doc.id && (
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={declineReason}
                        onChange={(e) => setDeclineReason(e.target.value)}
                        placeholder="Reason sent to the uploader"
                        className="flex-1 min-w-[200px] min-h-[40px] rounded-xl bg-white border border-[#1A1B20]/10 px-3 text-sm"
                      />
                      <TactileButton variant="dark" size="sm" onClick={() => handleDecline(doc)}>
                        Confirm decline
                      </TactileButton>
                    </div>
                  )}

                  {canManage(doc) && confirmDeleteId === doc.id && (
                    <div className="flex flex-wrap items-center gap-2 rounded-xl bg-[#FEF2F2] border border-[#FECACA] px-3 py-2">
                      <AlertTriangle className="w-4 h-4 text-[#B91C1C] shrink-0" />
                      <span className="text-sm font-semibold text-[#B91C1C] flex-1 min-w-[160px]">
                        Delete this document permanently?
                      </span>
                      <TactileButton variant="dark" size="sm" onClick={() => handleDelete(doc)}>
                        Yes, delete
                      </TactileButton>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </SurfaceCard>
      )}

      <DetailDialog
        open={Boolean(previewRecord)}
        onClose={() => setPreviewRecord(null)}
        title={previewRecord?.title ?? 'Document'}
        subtitle={previewRecord ? `${previewRecord.courseCode}, ${previewRecord.pageCount} page(s)` : undefined}
        icon={<FileText className="w-4 h-4" />}
        maxWidthClass="max-w-3xl"
        maxHeightClass="max-h-[90dvh]"
        footer={null}
      >
        {previewRecord && (
          <div className="space-y-4">
            <TactileButton
              variant="light"
              size="sm"
              icon={<Download className="w-3.5 h-3.5" />}
              onClick={() => void openOriginal(previewRecord)}
            >
              Download original
            </TactileButton>
            {(previewRecord.previousOriginals?.length ?? 0) > 0 && (
              <div className="space-y-2">
                <p className="text-sm font-semibold text-[#1A1B20]">Earlier versions</p>
                {[...(previewRecord.previousOriginals ?? [])].reverse().map((prev) => (
                  <div key={`${prev.sha256}-${prev.replacedAt}`} className="flex items-center justify-between gap-3">
                    <p className="text-sm text-[#1A1B20] break-words min-w-0">
                      {prev.originalFileName} ({formatBytes(prev.fileSizeBytes)}), replaced{' '}
                      {new Date(prev.replacedAt).toLocaleDateString()}
                    </p>
                    <TactileButton
                      variant="light"
                      size="sm"
                      icon={<Download className="w-3.5 h-3.5" />}
                      onClick={() => void openOriginal(prev)}
                    >
                      Download
                    </TactileButton>
                  </div>
                ))}
              </div>
            )}
            {previewRecord.extractedText.trim() ? (
              <pre className="whitespace-pre-wrap break-words text-sm text-[#1A1B20] font-sans">
                {previewRecord.extractedText}
              </pre>
            ) : (
              <p className="text-sm text-[#1A1B20]">
                No text was read from this file. The original is stored unchanged.
              </p>
            )}
          </div>
        )}
      </DetailDialog>

      <DetailDialog
        open={Boolean(editingDoc)}
        onClose={() => setEditingDoc(null)}
        title="Edit document"
        icon={<Pencil className="w-5 h-5" />}
        footer={
          <div className="flex justify-end gap-2">
            <TactileButton variant="light" size="md" onClick={() => setEditingDoc(null)}>
              Cancel
            </TactileButton>
            <TactileButton variant="dark" size="md" onClick={handleSaveEdit}>
              Update
            </TactileButton>
          </div>
        }
      >
        <div className="space-y-3">
          {(
            [
              ['Title', 'title'],
              ['Course code', 'courseCode'],
              ['Course title', 'courseTitle'],
              ['Session (2023/2024)', 'session'],
            ] as const
          ).map(([label, key]) => (
            <label key={key} className="block text-sm font-semibold text-[#1A1B20]">
              {label}
              <input
                type="text"
                value={editForm[key]}
                onChange={(e) => setEditForm((prev) => ({ ...prev, [key]: e.target.value }))}
                className={inputClass}
              />
            </label>
          ))}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="block text-sm font-semibold text-[#1A1B20]">
              Level
              <select
                value={editForm.level}
                onChange={(e) => setEditForm((prev) => ({ ...prev, level: e.target.value as StudentLevel }))}
                className={inputClass}
              >
                {LEVEL_OPTIONS.map((lvl) => (
                  <option key={lvl} value={lvl}>
                    {lvl}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm font-semibold text-[#1A1B20]">
              Semester
              <select
                value={editForm.semester}
                onChange={(e) => setEditForm((prev) => ({ ...prev, semester: e.target.value as SemesterType }))}
                className={inputClass}
              >
                {SEMESTER_OPTIONS.map((sem) => (
                  <option key={sem} value={sem}>
                    {sem}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm font-semibold text-[#1A1B20]">
              Type
              <select
                value={editForm.category}
                onChange={(e) => setEditForm((prev) => ({ ...prev, category: e.target.value as AcademicDocCategory }))}
                className={inputClass}
              >
                {(Object.keys(CATEGORY_LABELS) as AcademicDocCategory[]).map((cat) => (
                  <option key={cat} value={cat}>
                    {CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </DetailDialog>
    </div>
  );
};
