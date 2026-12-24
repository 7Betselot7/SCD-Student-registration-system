/**
 * API data-transfer types — mirror docs/openapi.yaml exactly.
 *
 * Field casing is preserved from the backend on purpose (no normalization
 * layer): applications/history/documents are snake_case over JSON, while
 * the auth user, payments and notifications are camelCase.
 */

export type Role = 'student' | 'registrar';

/** POST /api/auth/register | login | me → `{ user }` (camelCase). */
export interface SafeUser {
  id: number;
  name: string;
  email: string;
  role: Role;
}

/** Persistent application status enum (migration 001). */
export type ApplicationStatus =
  | 'draft'
  | 'submitted'
  | 'needs_adjustment'
  | 'approved'
  | 'rejected'
  | 'payment_pending'
  | 'registered';

/** Raw applications row as serialized over JSON (snake_case). */
export interface Application {
  id: number;
  student_id: number;
  status: ApplicationStatus;
  program_name: string;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Raw application_status_history row (snake_case, oldest first). */
export interface StatusHistoryEntry {
  id: number;
  application_id: number;
  from_status: ApplicationStatus | null;
  to_status: ApplicationStatus;
  action: string;
  actor_id: number | null;
  comment: string | null;
  created_at: string;
}

/** Public document view — no storage details are exposed (snake_case). */
export type DocumentCategory = 'national_id' | 'education_certificate';

export interface SafeDocument {
  id: number;
  application_id: number;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  uploaded_by: number;
  /** Stage 1: null = legacy row from before categories existed. */
  category: DocumentCategory | null;
  /** false when superseded by a newer National ID upload (soft replace). */
  is_active: boolean;
  created_at: string;
}

/** Student profile fields (Stage 1, snake_case — mirrors docs/openapi.yaml). */
export interface StudentProfile {
  id: number;
  email: string;
  role: Role;
  first_name: string | null;
  last_name: string | null;
  date_of_birth: string | null;
  gender: string | null;
  phone: string | null;
  previous_school: string | null;
  current_education_level: string | null;
  has_profile_image: boolean;
  profile_updated_at: string | null;
}

/** Profile-slice readiness: missing holds unfilled readiness keys (profile fields, then `profile_image`). */
export interface ProfileReadiness {
  complete: boolean;
  missing: string[];
}

/** GET/PATCH /api/profile → `{ profile, readiness }`. */
export interface ProfileEnvelope {
  profile: StudentProfile;
  readiness: ProfileReadiness;
}

/** Partial profile update payload (only provided keys are written). */
export type ProfileUpdate = Partial<
  Pick<
    StudentProfile,
    | 'first_name'
    | 'last_name'
    | 'date_of_birth'
    | 'gender'
    | 'phone'
    | 'previous_school'
    | 'current_education_level'
  >
>;

export type PaymentStatus = 'pending' | 'confirmed' | 'failed' | 'cancelled';

/** Safe payment DTO (camelCase; amount is NUMERIC → number). */
export interface SafePayment {
  id: number;
  applicationId: number;
  amount: number;
  currency: string;
  status: PaymentStatus;
  txId: string | null;
  /**
   * Chapa hosted-checkout URL — present only while the payment is pending
   * (the browser redirects there to pay); null afterwards.
   */
  checkoutUrl: string | null;
  createdAt: string;
  confirmedAt: string | null;
}

/** Money value in major units + currency (receipt lines). */
export interface ReceiptMoney {
  amount: number;
  currency: string;
}

/**
 * Persistent payment receipt — every value is server-generated from
 * provider-verified, persisted data (GET /api/payments/:id/receipt).
 * The registration fee stays separate from Chapa's service fee;
 * `totalCharged` (fee + service fee) is only present for a confirmed
 * payment.
 */
export interface PaymentReceipt {
  /** Internal receipt number, e.g. SCD-PAY-801. */
  receiptNumber: string;
  status: PaymentStatus;
  paymentId: number;
  applicationId: number;
  studentName: string;
  programName: string;
  registrationFee: ReceiptMoney;
  /** Chapa's verified service fee — null when never reported. */
  serviceFee: ReceiptMoney | null;
  /** Registration fee + service fee; only for confirmed payments. */
  totalCharged: ReceiptMoney | null;
  currency: string;
  /** Confirmation time (null until Chapa verified SUCCESS). */
  paidAt: string | null;
  /** Provider payment method (telebirr / card / …) when available. */
  paymentMethod: string | null;
  merchantReference: string | null;
  /** The ACTUAL Chapa reference (HCVi…), separate from ours. */
  chapaReference: string | null;
  txId: string | null;
  createdAt: string;
}

/** API-facing notification projection (camelCase; no dedup key). */
export interface SafeNotification {
  id: number;
  userId: number;
  type: string;
  message: string;
  applicationId: number | null;
  isRead: boolean;
  createdAt: string;
}

/** Registrar review decisions accepted by POST /api/applications/:id/review. */
export type ReviewDecision = 'approve' | 'reject' | 'return';

/** GET /api/reports/summary (camelCase; every status key, zeros included). */
export interface SummaryReport {
  total: number;
  byStatus: Record<ApplicationStatus, number>;
}

/** Optional report query filters (empty strings are treated as absent). */
export interface ReportFilters {
  status?: ApplicationStatus;
  fromDate?: string;
  toDate?: string;
}
