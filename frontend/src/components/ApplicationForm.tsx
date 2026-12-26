/**
 * Program form — shared by "New application" (create) and
 * "Edit program name" (draft / needs_adjustment). Stage 1: the free-text
 * field is gone — the value must be an explicit pick from the verified
 * catalogue (GET /api/programs). A legacy prefill that is not in the
 * catalogue blocks saving until the student picks a catalogue entry.
 * Field-level validation stays the backend's job.
 */
import { useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { listPrograms } from '../api/programs';
import { useResource } from '../hooks/useResource';
import ProgramPicker from './ProgramPicker';

interface ApplicationFormProps {
  initialValue?: string;
  submitLabel: string;
  onSubmit: (programName: string) => Promise<void>;
  onCancel?: () => void;
}

export default function ApplicationForm({
  initialValue = '',
  submitLabel,
  onSubmit,
  onCancel,
}: ApplicationFormProps) {
  const catalogue = useResource((signal) => listPrograms(signal));
  const [programName, setProgramName] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const programmes = catalogue.data?.programs ?? null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);

    const selected = programName.trim();
    if (selected.length === 0) {
      setError('Choose a programme from the verified list.');
      return;
    }
    if (programmes === null) {
      setError('The programme catalogue is still loading. Please try again.');
      return;
    }
    if (!programmes.includes(selected)) {
      setError('Only verified catalogue programmes can be selected. Pick one from the list.');
      return;
    }

    setSubmitting(true);
    try {
      await onSubmit(selected);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <form className="program-form" onSubmit={(event) => void handleSubmit(event)}>
      {error ? (
        <div className="error-notice" role="alert">
          <p>{error}</p>
        </div>
      ) : null}
      <ProgramPicker
        inputId="program-name"
        value={programName}
        onChange={setProgramName}
        programs={programmes}
        catalogueError={catalogue.error}
        onRetryCatalogue={catalogue.reload}
      />
      <div className="btn-row">
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? 'Saving…' : submitLabel}
        </button>
        {onCancel ? (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onCancel}
            disabled={submitting}
          >
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}
