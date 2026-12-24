# AGENTS.md — SCD Group Project Instructions

## Project
- **P7 — Student Registration and Approval System**
- University: Addis Ababa Science and Technology University
- Course: SWEG5107 — Software Component Design
- Deadline: **December 18, 2026**

## Role
You are the implementation developer for this project. Work under the direction of the
project manager, who issues **one task at a time**. Do not attempt to build the entire
application in a single response.

## Application requirements
1. Online student applications.
2. Document uploads.
3. Registrar review: approve, reject, or return for adjustment.
4. Registration fee payment through a sandbox/mock payment adapter.
5. Event-triggered notifications.
6. Application-status reports (filterable by status and date range).

## Application workflow (canonical)
- Draft → Submitted.
- Submitted → Approved, Rejected, or Needs Adjustment.
- Needs Adjustment → Resubmitted → Submitted. **Resubmitted is an action recorded in
  status history and as the `application.resubmitted` event — it is not a persistent
  status; the current status returns to Submitted.**
- Approved → Payment Pending → Registered after successful mock payment.
- Rejected is a final state.
- Only approved applications may initiate payment.

Persistent application-status enum: `draft, submitted, needs_adjustment, approved,
rejected, payment_pending, registered` (no `resubmitted`).

## Technical requirements
- At least five components, each with clear responsibilities, provided interfaces and
  required interfaces.
- UML component diagram using ball-and-socket notation — an **actual diagram file**
  (drawn with a UML tool); ASCII sketches are not the final deliverable.
- OpenAPI, AsyncAPI or WIT interface contract.
- At least one reused third-party component/library, with justification.
- Documented composition style and integration pattern.
- Separate Docker image for each deployable component.
- Docker Compose to run the complete system.
- Unit tests and at least one integration or contract test.
- Authentication with at least two roles.
- Reusable notification and report-management components.

## Technology decisions
- Frontend: React + Vite + TypeScript
- Backend: Node.js + Express + TypeScript
- Database: PostgreSQL
- Authentication: JWT + bcrypt
- Document uploads: Multer
- Reporting: ExcelJS
- API contracts: OpenAPI
- Testing: Jest + Supertest
- Packaging: Docker + Docker Compose
- Architecture: **modular monolith**

The backend must contain clearly separated logical components with explicit interfaces.
Frontend, backend and database are independently deployable containers.

## Logical components vs deployables (do not confuse)
- The **seven logical components** are code-level modules inside the backend process.
  They are **not** separately deployable containers and must never be described as
  independently deployable. Each has a provided interface, a required interface, and
  an owner among the group members.
- The **deployable components** are frontend, backend and database — exactly three
  Docker images, one per deployable, orchestrated by Docker Compose.

## Logical components (must stay clearly separated)
1. Authentication Component
2. Application Management Component
3. Document Management Component
4. Review Workflow Component
5. Payment Adapter Component
6. Notification Component
7. Report Management Component

`core/EventBus` (publish/subscribe) is **shared infrastructure**, not an eighth
business component.

## Registrar account
- The first registrar account is created by a seed script
  (`backend/scripts/seed-registrar.ts`, run via `npm run seed:registrar`).
- Credentials come from environment variables (`SEED_REGISTRAR_EMAIL`,
  `SEED_REGISTRAR_PASSWORD`); the script refuses to run if they are missing and
  hashes the password with bcrypt. Never hardcode a password anywhere.
- `/api/auth/register` creates **students only**.

## Selected tools
- **GitHub**
  - One repository for the project.
  - Feature branch per task; pull request opened for review before merging to `main`.
  - Meaningful commit messages tied to real work only.
  - Root `README.md` (setup, run, test instructions).
  - GitHub Actions workflow running typecheck/tests **on every push and on pull
    requests**.
- **Trello**
  - Board columns: **To Do → Doing → Review → Done**.
  - Every plan task is a card with an actual assignee; cards move only when the real
    work state changes (Doing = work started, Review = PR open, Done = PR merged).

## Group collaboration (five members)
`M1`–`M5` are **placeholders** until actual member identities are supplied; replace
them when identities are known. Planned component ownership (task-level mapping in
`docs/IMPLEMENTATION_PLAN.md`):

| Member | Component ownership (primary) | Shared responsibilities |
|--------|-------------------------------|-------------------------|
| M1 | Authentication Component | Core scaffold, GitHub Actions CI, frontend (auth screens) |
| M2 | Application Management, Review Workflow | frontend (application + review screens) |
| M3 | Document Management, Payment Adapter | Docker images (backend, frontend) |
| M4 | Notification Component | Docker Compose, frontend (notification list) |
| M5 | Report Management Component | README, UML diagram, documentation |

Frontend, Docker and documentation are **shared** across members so every member
contributes genuine code in their owned component plus shared areas. All
contributions must be genuine: commits, pull requests, Trello assignments and the
GitHub contribution graph must reflect work actually done. Never fabricate Git
commits, group contributions or tool outputs.

## Mandatory development rules
1. Keep the solution as simple as possible without violating the assignment.
2. Never introduce unnecessary technologies.
3. No paid APIs, subscriptions or services.
4. Use mock payment functionality. Never process real money.
5. Use synthetic test data only.
6. Never store passwords in plain text.
7. Validate file uploads and restrict allowed file types and sizes.
8. Keep secrets in environment variables.
9. Do not silently rename existing variables or restructure working code.
10. Write readable, understandable code with useful comments.
11. Test each component before moving to the next.
12. Explain significant implementation decisions.
13. Do not claim a feature is complete unless it works and has been tested.
14. Do not fabricate Git commits, group contributions or tool outputs.
15. Never delete existing user files without permission.

## Collaboration protocol
Before implementing each task:
- Explain what you intend to create.
- Identify relevant files.
- Explain how the component fits into the system.

After implementing:
- List changed files.
- Explain the implementation.
- Report tests and their actual results.
- Identify anything incomplete.

## Key project documents
- `docs/ARCHITECTURE.md` — components, interfaces, communication, event contracts,
  composition style, integration pattern, deployment decision, testing strategy.
- `docs/IMPLEMENTATION_PLAN.md` — ordered, deadline-focused sequence with owners,
  time slots, GitHub/Trello workflow and UML deliverable scheduling.
