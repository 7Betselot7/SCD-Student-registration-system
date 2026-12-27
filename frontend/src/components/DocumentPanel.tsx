/**
 * Documents panel — Stage 1 categorized slots for one application:
 *
 * - National ID (required): exactly one ACTIVE upload; a new upload
 *   soft-replaces the previous one (server keeps the old row inactive as
 *   history). Replaced rows are shown dimmed with a "replaced" tag.
 * - Education certificates (required): one or more uploads, all active.
 * - Other documents: legacy rows uploaded before categories existed
 *   (category null) — still listed and downloadable, never counted as a
 *   required slot.
 *
 * Each slot shows a ready/missing badge so the student sees submission
 * readiness before pressing Submit. Download uses an authenticated blob
 * fetch; the backend re-validates type, size and content bytes — the
 * accept attribute and hint text are only a convenience. Uploads are
 * offered while the application is draft or needs_adjustment (workflow
 * guidance; the backend authorizes by ownership).
 */
import { useState, type ChangeEvent, type ReactNode } from 'react';
import { ApiError } from '../api/client';
import { downloadDocument, listDocuments, uploadDocument } from '../api/documents';
import { saveBlob } from '../download';
import { ErrorNotice, Loading } from './Feedback';
import { useResource } from '../hooks/useResource';
import { formatBytes, formatDate } from '../format';
import type { DocumentCategory, SafeDocument } from '../types';

interface DocumentPanelProps {
  applicationId: number;
  canUpload: boolean;
}

type Slot = Extract<DocumentCategory, 'national_id' | 'education_certificate'>;

const SLOT_LABELS: Record<Slot, string> = {
  national_id: 'National ID',
  education_certificate: 'Education certificates',
};

function ReadyBadge({ ready }: { ready: boolean }) {
  return ready ? (
    <span className="ready-badge ready-badge-ok" role="status">
      Ready
    </span>
  ) : (
    <span className="ready-badge ready-badge-missing" role="status">
      Required
    </span>
  );
}

export default function DocumentPanel({ applicationId, canUpload }: DocumentPanelProps) {
  const { data, error, reload } = useResource(async (signal) => {
    const result = await listDocuments(applicationId, signal);
    return result.documents;
  });
  const [selectedFiles, setSelectedFiles] = useState<Record<Slot, File | null>>({
    national_id: null,
    education_certificate: null,
  });
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Slot | 'download' | null>(null);

  const documents = data ?? [];

  // --- derived slot state -------------------------------------------------
  const activeNationalId =
    documents.find((doc) => doc.category === 'national_id' && doc.is_active) ?? null;
  const replacedNationalIds = documents.filter(
    (doc) => doc.category === 'national_id' && !doc.is_active,
  );
  const certificates = documents.filter((doc) => doc.category === 'education_certificate');
  const others = documents.filter((doc) => doc.category === null);

  function handleFileChange(slot: Slot, event: ChangeEvent<HTMLInputElement>): void {
    setActionError(null);
    setSelectedFiles((previous) => ({ ...previous, [slot]: event.target.files?.[0] ?? null }));
  }

  async function handleUpload(slot: Slot): Promise<void> {
    const file = selectedFiles[slot];
    if (file === null) return;
    setActionError(null);
    setBusy(slot);
    try {
      await uploadDocument(applicationId, file, slot);
      setSelectedFiles((previous) => ({ ...previous, [slot]: null }));
      reload();
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
      );
    } finally {
      setBusy(null);
    }
  }

  async function handleDownload(documentId: number): Promise<void> {
    setActionError(null);
    setBusy('download');
    try {
      const { blob, filename } = await downloadDocument(documentId);
      saveBlob(blob, filename);
    } catch (err) {
      setActionError(
        err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.',
      );
    } finally {
      setBusy(null);
    }
  }

  function renderRow(document: SafeDocument, note?: string): ReactNode {
    return (
      <li key={document.id} className={document.is_active ? 'doc-row' : 'doc-row doc-row-muted'}>
        <span className="doc-name" title={document.original_name}>
          {document.original_name}
          {note ? <span className="doc-tag">{note}</span> : null}
        </span>
        <span className="doc-meta tabular">
          {formatBytes(document.size_bytes)} · {formatDate(document.created_at)}
        </span>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          onClick={() => void handleDownload(document.id)}
          disabled={busy !== null}
        >
          {busy === 'download' ? 'Downloading…' : 'Download'}
        </button>
      </li>
    );
  }

  function renderUploadBlock(slot: Slot): ReactNode {
    if (!canUpload) return null;
    const hasActive = slot === 'national_id' ? activeNationalId !== null : certificates.length > 0;
    const label =
      slot === 'national_id'
        ? hasActive
          ? 'Replace National ID'
          : 'Upload National ID'
        : 'Add certificate';
    return (
      <div className="upload-block">
        <div className="field">
          <label htmlFor={`upload-${slot}-${applicationId}`}>
            {hasActive ? `Replace / add another ${SLOT_LABELS[slot].toLowerCase()}` : `Add ${SLOT_LABELS[slot].toLowerCase()}`}
          </label>
          <input
            id={`upload-${slot}-${applicationId}`}
            type="file"
            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
            onChange={(event) => handleFileChange(slot, event)}
          />
          <p className="field-hint">PDF, JPEG or PNG, up to 5 MB. The server verifies file contents.</p>
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void handleUpload(slot)}
          disabled={selectedFiles[slot] === null || busy !== null}
        >
          {busy === slot ? 'Uploading…' : label}
        </button>
      </div>
    );
  }

  return (
    <section className="panel" aria-label="Supporting documents">
      <h2>Documents</h2>

      {actionError ? (
        <div className="error-notice" role="alert">
          <p>{actionError}</p>
        </div>
      ) : null}
      {error && data === null ? <ErrorNotice message={error} onRetry={reload} /> : null}
      {data === null && error === null ? <Loading label="Loading documents…" /> : null}

      {data !== null ? (
        <>
          {/* --- Required slot: National ID (single, replaceable) --- */}
          <div className="doc-slot">
            <div className="doc-slot-head">
              <h3>{SLOT_LABELS.national_id}</h3>
              <ReadyBadge ready={activeNationalId !== null} />
            </div>
            {activeNationalId !== null ? (
              <ul className="doc-list">{renderRow(activeNationalId)}</ul>
            ) : (
              <p className="panel-empty">No National ID uploaded yet — required before submitting.</p>
            )}
            {replacedNationalIds.length > 0 ? (
              <ul className="doc-list">
                {replacedNationalIds.map((doc) => renderRow(doc, 'replaced'))}
              </ul>
            ) : null}
            {renderUploadBlock('national_id')}
          </div>

          {/* --- Required slot: education certificates (multi) --- */}
          <div className="doc-slot">
            <div className="doc-slot-head">
              <h3>{SLOT_LABELS.education_certificate}</h3>
              <ReadyBadge ready={certificates.length > 0} />
            </div>
            {certificates.length > 0 ? (
              <ul className="doc-list">{certificates.map((doc) => renderRow(doc))}</ul>
            ) : (
              <p className="panel-empty">
                No education certificate uploaded yet — required before submitting.
              </p>
            )}
            {renderUploadBlock('education_certificate')}
          </div>

          {/* --- Legacy / uncategorized rows --- */}
          {others.length > 0 ? (
            <div className="doc-slot">
              <div className="doc-slot-head">
                <h3>Other documents</h3>
              </div>
              <ul className="doc-list">{others.map((doc) => renderRow(doc))}</ul>
            </div>
          ) : null}

          {documents.length === 0 && !canUpload ? (
            <p className="panel-empty">No documents uploaded yet.</p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
