/**
 * Profile page (Stage 1) — student onboarding: personal details,
 * readiness report and profile image.
 *
 * Data source is the AuthContext profile (fetched at boot/login), so the
 * route guard and this page always agree. Saving uses PATCH /api/profile
 * (partial update — empty fields are OMITTED, never sent as '', so a
 * blank box cannot wipe an existing value) and the returned envelope is
 * applied back to the context without a refetch. The profile image is a
 * separate upload (JPEG/PNG ≤ 2 MB, magic bytes verified server-side).
 */
import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { downloadProfileImage, updateProfile, uploadProfileImage } from '../api/auth';
import { useAuth } from '../auth/AuthContext';
import { ErrorNotice, Loading } from '../components/Feedback';
import { navigate } from '../router';
import type { ProfileUpdate, StudentProfile } from '../types';

/** Friendly names for the readiness keys returned by the backend. */
export const PROFILE_FIELD_LABELS: Record<string, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  date_of_birth: 'Date of birth',
  gender: 'Gender',
  phone: 'Phone',
  previous_school: 'Previous school',
  current_education_level: 'Current education level',
  profile_image: 'Profile image',
};

interface FormState {
  first_name: string;
  last_name: string;
  date_of_birth: string;
  gender: string;
  phone: string;
  previous_school: string;
  current_education_level: string;
}

function toForm(profile: StudentProfile): FormState {
  return {
    first_name: profile.first_name ?? '',
    last_name: profile.last_name ?? '',
    date_of_birth: profile.date_of_birth ?? '',
    gender: profile.gender ?? '',
    phone: profile.phone ?? '',
    previous_school: profile.previous_school ?? '',
    current_education_level: profile.current_education_level ?? '',
  };
}

function isEmpty(value: string): boolean {
  return value.trim().length === 0;
}

export default function ProfilePage() {
  const { profile, applyProfile, refreshProfile } = useAuth();

  const [form, setForm] = useState<FormState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageBusy, setImageBusy] = useState(false);

  // First successful load seeds the form; later context updates (after a
  // save) intentionally do NOT clobber in-progress edits.
  useEffect(() => {
    if (profile !== null && form === null) {
      setForm(toForm(profile.profile));
    }
  }, [profile, form]);

  // Initial load when boot/login has not produced a profile yet.
  useEffect(() => {
    if (profile === null && !loadFailed) {
      void refreshProfile().then((envelope) => setLoadFailed(envelope === null));
    }
    // Only on mount — subsequent refreshes are explicit user actions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load (and re-load after replacements) the current image bytes.
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    if (profile?.profile.has_profile_image !== true) {
      setImageUrl(null);
      return () => {
        cancelled = true;
      };
    }
    void downloadProfileImage()
      .then(({ blob }) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setImageUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setImageUrl(null);
      });
    return () => {
      cancelled = true;
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
    };
  }, [profile?.profile.has_profile_image, imageBusy]);

  function handleChange(field: keyof FormState, event: ChangeEvent<HTMLInputElement | HTMLSelectElement>): void {
    setSaved(false);
    setError(null);
    setForm((previous) => (previous === null ? previous : { ...previous, [field]: event.target.value }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (form === null) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      // Partial update: only NON-EMPTY fields are sent (empty = "leave
      // as-is"; the backend rejects '' outright).
      const input: ProfileUpdate = {};
      for (const key of Object.keys(form) as Array<keyof FormState>) {
        const value = form[key].trim();
        if (!isEmpty(value)) input[key] = value;
      }
      if (Object.keys(input).length === 0) {
        setError('Fill in at least one field before saving.');
        setSaving(false);
        return;
      }
      const envelope = await updateProfile(input);
      applyProfile(envelope);
      setForm(toForm(envelope.profile));
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  async function handleImageUpload(): Promise<void> {
    if (imageFile === null) return;
    setImageBusy(true);
    setError(null);
    try {
      const envelope = await uploadProfileImage(imageFile);
      applyProfile(envelope);
      setImageFile(null);
      setSaved(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the server. Please try again.');
    } finally {
      setImageBusy(false);
    }
  }

  async function handleRetryLoad(): Promise<void> {
    setLoadFailed(false);
    const envelope = await refreshProfile();
    setLoadFailed(envelope === null);
  }

  if (profile === null) {
    return (
      <>
        <div className="page-title-row">
          <h1>Your profile</h1>
        </div>
        {loadFailed ? (
          <ErrorNotice message="Your profile could not be loaded." onRetry={() => void handleRetryLoad()} />
        ) : (
          <Loading label="Loading your profile…" />
        )}
      </>
    );
  }

  const { readiness } = profile;
  const complete = readiness.complete;

  return (
    <>
      <div className="page-title-row">
        <h1>Your profile</h1>
        {complete ? (
          <span className="ready-badge ready-badge-ok" role="status">
            Profile complete
          </span>
        ) : (
          <span className="ready-badge ready-badge-missing" role="status">
            {readiness.missing.length} field{readiness.missing.length === 1 ? '' : 's'} to complete
          </span>
        )}
      </div>

      {!complete ? (
        <div className="info-notice" role="status">
          <strong>Complete your profile to submit applications.</strong>
          <ul className="missing-list">
            {readiness.missing.map((key) => (
              <li key={key}>{PROFILE_FIELD_LABELS[key] ?? key}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="success-notice" role="status">
          Profile complete — you can submit applications from{' '}
          <a href="#/applications">your applications</a>.
        </div>
      )}

      {error ? <ErrorNotice message={error} /> : null}
      {saved && !error ? (
        <div className="success-notice" role="status">
          Saved.
        </div>
      ) : null}

      <div className="detail-grid">
        <div className="detail-main">
          <section className="panel" aria-label="Personal details">
            <h2>Personal details</h2>
            <form onSubmit={(event) => void handleSubmit(event)}>
              <div className="field-row">
                <div className="field">
                  <label htmlFor="first-name">First name</label>
                  <input
                    id="first-name"
                    type="text"
                    maxLength={100}
                    value={form?.first_name ?? ''}
                    onChange={(event) => handleChange('first_name', event)}
                    disabled={form === null}
                  />
                </div>
                <div className="field">
                  <label htmlFor="last-name">Last name</label>
                  <input
                    id="last-name"
                    type="text"
                    maxLength={100}
                    value={form?.last_name ?? ''}
                    onChange={(event) => handleChange('last_name', event)}
                    disabled={form === null}
                  />
                </div>
              </div>

              <div className="field-row">
                <div className="field">
                  <label htmlFor="date-of-birth">Date of birth</label>
                  <input
                    id="date-of-birth"
                    type="date"
                    value={form?.date_of_birth ?? ''}
                    onChange={(event) => handleChange('date_of_birth', event)}
                    disabled={form === null}
                  />
                </div>
                <div className="field">
                  <label htmlFor="gender">Gender</label>
                  <select
                    id="gender"
                    value={form?.gender ?? ''}
                    onChange={(event) => handleChange('gender', event)}
                    disabled={form === null}
                  >
                    <option value="">Select…</option>
                    <option value="female">Female</option>
                    <option value="male">Male</option>
                    <option value="other">Other</option>
                  </select>
                </div>
              </div>

              <div className="field">
                <label htmlFor="phone">Phone</label>
                <input
                  id="phone"
                  type="tel"
                  maxLength={30}
                  placeholder="+251…"
                  value={form?.phone ?? ''}
                  onChange={(event) => handleChange('phone', event)}
                  disabled={form === null}
                />
              </div>

              <div className="field">
                <label htmlFor="previous-school">Previous school</label>
                <input
                  id="previous-school"
                  type="text"
                  maxLength={255}
                  value={form?.previous_school ?? ''}
                  onChange={(event) => handleChange('previous_school', event)}
                  disabled={form === null}
                />
              </div>

              <div className="field">
                <label htmlFor="education-level">Current education level</label>
                <input
                  id="education-level"
                  type="text"
                  maxLength={100}
                  placeholder="e.g. Grade 12"
                  value={form?.current_education_level ?? ''}
                  onChange={(event) => handleChange('current_education_level', event)}
                  disabled={form === null}
                />
                <p className="field-hint">
                  Leave a field blank to keep its current value. Your email ({profile.profile.email}) comes
                  from your account and cannot be changed here.
                </p>
              </div>

              <div className="btn-row">
                <button type="submit" className="btn btn-primary" disabled={saving || form === null}>
                  {saving ? 'Saving…' : 'Save profile'}
                </button>
                {!complete ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => navigate('#/applications')}
                  >
                    Go to applications
                  </button>
                ) : null}
              </div>
            </form>
          </section>
        </div>

        <aside className="detail-side">
          <section className="panel" aria-label="Profile image">
            <h2>Profile image</h2>
            {profile.profile.has_profile_image && imageUrl !== null ? (
              <img className="profile-image" src={imageUrl} alt="Your profile" />
            ) : (
              <p className="panel-empty">
                No profile image uploaded yet — required before submitting applications.
              </p>
            )}
            <div className="field">
              <label htmlFor="profile-image-file">Upload or replace</label>
              <input
                id="profile-image-file"
                type="file"
                accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                onChange={(event) => setImageFile(event.target.files?.[0] ?? null)}
              />
              <p className="field-hint">JPEG or PNG, up to 2 MB. The server verifies file contents.</p>
            </div>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleImageUpload()}
                disabled={imageFile === null || imageBusy}
              >
                {imageBusy ? 'Uploading…' : profile.profile.has_profile_image ? 'Replace image' : 'Upload image'}
              </button>
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}
