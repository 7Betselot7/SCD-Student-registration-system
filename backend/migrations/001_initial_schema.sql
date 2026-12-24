-- 001_initial_schema.sql — SCD P7 foundation schema.
-- One table set per logical component; no cross-component joins.
-- Application status enum intentionally has NO 'resubmitted' value:
-- resubmission is an action recorded in application_status_history
-- (see docs/ARCHITECTURE.md §1).

-- ===========================================================================
-- Authentication Component
-- ===========================================================================
CREATE TYPE user_role AS ENUM ('student', 'registrar');

CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  email         VARCHAR(255) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,          -- bcrypt only, never plaintext
  full_name     VARCHAR(255) NOT NULL,
  role          user_role NOT NULL DEFAULT 'student',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===========================================================================
-- Application Management Component (owns the state machine)
-- ===========================================================================
CREATE TYPE application_status AS ENUM (
  'draft',
  'submitted',
  'needs_adjustment',
  'approved',
  'rejected',
  'payment_pending',
  'registered'
  -- NOTE: no 'resubmitted' — it is an action/history event, not a status
);

CREATE TABLE applications (
  id           BIGSERIAL PRIMARY KEY,
  student_id   BIGINT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  status       application_status NOT NULL DEFAULT 'draft',
  program_name VARCHAR(255) NOT NULL DEFAULT '',
  submitted_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_applications_student_id ON applications (student_id);
CREATE INDEX idx_applications_status ON applications (status);

-- Status transition log: includes the 'resubmitted' action on resubmission.
CREATE TABLE application_status_history (
  id             BIGSERIAL PRIMARY KEY,
  application_id BIGINT NOT NULL REFERENCES applications (id) ON DELETE CASCADE,
  from_status    application_status,             -- NULL on first entry (draft created)
  to_status      application_status NOT NULL,
  action         VARCHAR(50) NOT NULL,           -- submit | approve | reject | return | resubmit | payment_initiated | payment_confirmed | payment_failed | ...
  actor_id       BIGINT REFERENCES users (id) ON DELETE SET NULL,
  comment        TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_status_history_application ON application_status_history (application_id);
CREATE INDEX idx_status_history_created_at ON application_status_history (created_at);

-- ===========================================================================
-- Document Management Component
-- ===========================================================================
CREATE TABLE documents (
  id             BIGSERIAL PRIMARY KEY,
  application_id BIGINT NOT NULL REFERENCES applications (id) ON DELETE CASCADE,
  original_name  VARCHAR(255) NOT NULL,
  stored_name    VARCHAR(255) NOT NULL UNIQUE,   -- random name on disk
  mime_type      VARCHAR(100) NOT NULL,          -- application/pdf | image/jpeg | image/png
  size_bytes     BIGINT NOT NULL
                 CHECK (size_bytes > 0 AND size_bytes <= 5242880), -- ≤ 5 MB
  uploaded_by    BIGINT NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_documents_application ON documents (application_id);

-- ===========================================================================
-- Payment Adapter Component (mock/sandbox only — no real money)
-- ===========================================================================
CREATE TYPE payment_status AS ENUM ('pending', 'confirmed', 'failed');

CREATE TABLE payments (
  id             BIGSERIAL PRIMARY KEY,
  application_id BIGINT NOT NULL REFERENCES applications (id) ON DELETE RESTRICT,
  amount         NUMERIC(10, 2) NOT NULL CHECK (amount >= 0),
  currency       VARCHAR(3) NOT NULL DEFAULT 'ETB',
  status         payment_status NOT NULL DEFAULT 'pending',
  tx_id          VARCHAR(100) UNIQUE,             -- fake sandbox transaction id
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at   TIMESTAMPTZ
);

CREATE INDEX idx_payments_application ON payments (application_id);
CREATE INDEX idx_payments_status ON payments (status);

-- ===========================================================================
-- Notification Component (in-app records only)
-- ===========================================================================
CREATE TABLE notifications (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type           VARCHAR(50) NOT NULL,            -- e.g. application.submitted
  message        TEXT NOT NULL,
  application_id BIGINT REFERENCES applications (id) ON DELETE SET NULL,
  is_read        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_notifications_user ON notifications (user_id);
CREATE INDEX idx_notifications_user_unread ON notifications (user_id, is_read);

-- ===========================================================================
-- Report Management Component: no table of its own — it reads application
-- data through Application Management's getReportRows() port (ARCHITECTURE §2.7).
-- ===========================================================================
