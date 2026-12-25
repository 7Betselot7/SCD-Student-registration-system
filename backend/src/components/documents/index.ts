/**
 * Document Management component — public interface.
 *
 * Provided interface (HTTP): upload / list / download application documents
 * (see routes.ts). Required interfaces: Authentication (`authenticate`,
 * `requireRole`) and Application Management (`assertOwnership`, `getById`).
 *
 * `listByApplication` is the programmatic port other components use to read
 * document metadata; it performs no authorization (caller's responsibility).
 * `getDocumentReadiness` is the internal readiness port consumed by the
 * submission gate (missing national_id / education_certificate keys).
 */
export { documentsRouter } from './routes';
export {
  documentsService,
  listByApplication,
  getDocumentReadiness,
  MAX_FILE_SIZE,
  ALLOWED_TYPES,
} from './service';
export { documentsRepository } from './repository';
export type { DocumentCategory, DocumentRow, SafeDocument } from './types';
export { isDocumentCategory } from './types';
