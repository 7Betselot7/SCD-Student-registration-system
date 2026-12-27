/**
 * Document Management Component — unit tests.
 *
 * Mocks Application Management ports and the documents repository; uses the
 * REAL file system inside the test upload directory (UPLOAD_DIR from
 * setupEnv) to verify content sniffing, orphan cleanup and path guards.
 * Also covers the exported Multer file filter directly.
 */
import fs from 'fs';
import path from 'path';

jest.mock('../src/components/applications', () => ({
  assertOwnership: jest.fn(),
  getById: jest.fn(),
}));
jest.mock('../src/components/documents/repository', () => ({
  documentsRepository: {
    create: jest.fn(),
    promoteAsOnlyNationalId: jest.fn(),
    findById: jest.fn(),
    listByApplication: jest.fn(),
    listActiveCategories: jest.fn(),
  },
}));

import * as applications from '../src/components/applications';
import { documentsRepository } from '../src/components/documents/repository';
import {
  buildStoragePath,
  documentsService,
  listByApplication,
  MAX_FILE_SIZE,
} from '../src/components/documents/service';
import { documentFileFilter } from '../src/components/documents/routes';
import { AppError } from '../src/core/errors';
import { config } from '../src/core/config';

const mockOwnership =
  applications.assertOwnership as jest.MockedFunction<
    typeof applications.assertOwnership
  >;
const mockGetById = applications.getById as jest.MockedFunction<
  typeof applications.getById
>;
const mockCreate = documentsRepository.create as jest.MockedFunction<
  typeof documentsRepository.create
>;
const mockFindById = documentsRepository.findById as jest.MockedFunction<
  typeof documentsRepository.findById
>;
const mockListByApp = documentsRepository.listByApplication as jest.MockedFunction<
  typeof documentsRepository.listByApplication
>;

const PDF_BYTES = Buffer.from('%PDF-1.4\n%fake-pdf-content\n');
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03,
]);

/** Files written during a test — removed in afterEach. */
let fixtures: string[] = [];

async function writeFixture(name: string, content: Buffer): Promise<string> {
  await fs.promises.mkdir(config.uploadDir, { recursive: true });
  const filePath = path.join(config.uploadDir, name);
  await fs.promises.writeFile(filePath, content);
  fixtures.push(filePath);
  return filePath;
}

function makeFile(
  filePath: string,
  overrides: Partial<Express.Multer.File> = {},
): Express.Multer.File {
  return {
    fieldname: 'file',
    originalname: 'document.pdf',
    encoding: '7bit',
    mimetype: 'application/pdf',
    destination: config.uploadDir,
    filename: path.basename(filePath),
    path: filePath,
    size: fs.existsSync(filePath) ? fs.statSync(filePath).size : PDF_BYTES.length,
    ...overrides,
  } as Express.Multer.File;
}

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  application_id: 1,
  original_name: 'document.pdf',
  stored_name: 'stored.pdf',
  mime_type: 'application/pdf',
  size_bytes: PDF_BYTES.length,
  uploaded_by: 1,
  category: null,
  is_active: true,
  replaced_at: null,
  created_at: new Date(),
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  fixtures = [];
});

afterEach(async () => {
  for (const f of fixtures) {
    await fs.promises.unlink(f).catch(() => undefined);
  }
  fixtures = [];
});

// ---------------------------------------------------------------------------
// upload — validation and orphan cleanup
// ---------------------------------------------------------------------------
describe('upload', () => {
  test('stores a valid PDF and returns a document without stored_name', async () => {
    mockOwnership.mockResolvedValue({ id: 1 } as any);
    const filePath = await writeFixture('unit-upload.pdf', PDF_BYTES);
    fixtures.push(filePath);
    mockCreate.mockResolvedValue(row({ stored_name: path.basename(filePath) } as any));

    const result = await documentsService.upload(1, 1, makeFile(filePath));

    expect(mockOwnership).toHaveBeenCalledWith(1, 1);
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId: 1,
        uploadedBy: 1,
        mimeType: 'application/pdf',
        storedName: path.basename(filePath), // random name, never the client name
        originalName: 'document.pdf',
      }),
    );
    // Public view must not leak the storage filename.
    expect(result).not.toHaveProperty('stored_name');
    expect(result).toMatchObject({ id: 1, mime_type: 'application/pdf' });
    // Successful upload keeps the file on disk.
    expect(fs.existsSync(filePath)).toBe(true);
  });

  test('rejects contents that do not match the declared type and removes the file', async () => {
    const filePath = await writeFixture('unit-spoof.pdf', PNG_BYTES); // PNG bytes, .pdf name

    await expect(
      documentsService.upload(1, 1, makeFile(filePath, { originalname: 'spoof.pdf' })),
    ).rejects.toThrow('File contents do not match the declared file type');

    expect(mockCreate).not.toHaveBeenCalled();
    expect(fs.existsSync(filePath)).toBe(false); // no orphan left behind
  });

  test('rejects an empty file and removes it', async () => {
    const filePath = await writeFixture('unit-empty.pdf', Buffer.alloc(0));

    await expect(
      documentsService.upload(1, 1, makeFile(filePath, { size: 0 })),
    ).rejects.toThrow('The uploaded file is empty');

    expect(mockCreate).not.toHaveBeenCalled();
    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('rejects a file above 5 MB and removes it', async () => {
    const filePath = await writeFixture('unit-big.pdf', PDF_BYTES);

    await expect(
      documentsService.upload(
        1,
        1,
        makeFile(filePath, { size: MAX_FILE_SIZE + 1 }),
      ),
    ).rejects.toThrow('File exceeds the 5 MB limit');

    expect(mockCreate).not.toHaveBeenCalled();
    expect(fs.existsSync(filePath)).toBe(false);
    expect(MAX_FILE_SIZE).toBe(5 * 1024 * 1024); // matches schema CHECK
  });

  test('rejects a filename longer than 255 characters and removes the file', async () => {
    const filePath = await writeFixture('unit-longname.pdf', PDF_BYTES);

    await expect(
      documentsService.upload(
        1,
        1,
        makeFile(filePath, { originalname: `${'a'.repeat(256)}.pdf` }),
      ),
    ).rejects.toThrow('Filename is too long');

    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('removes the stored file when the application is not owned by the student', async () => {
    mockOwnership.mockRejectedValue(new AppError('Application not found', 404));
    const filePath = await writeFixture('unit-forbidden.pdf', PDF_BYTES);

    await expect(
      documentsService.upload(2, 1, makeFile(filePath)),
    ).rejects.toThrow('Application not found');

    expect(mockCreate).not.toHaveBeenCalled();
    expect(fs.existsSync(filePath)).toBe(false); // no orphan on 404 either
  });

  test('removes the stored file when the database insert fails', async () => {
    mockOwnership.mockResolvedValue({ id: 1 } as any);
    mockCreate.mockRejectedValue(new Error('db insert failed'));
    const filePath = await writeFixture('unit-dbfail.pdf', PDF_BYTES);

    await expect(documentsService.upload(1, 1, makeFile(filePath))).rejects.toThrow(
      'db insert failed',
    );

    expect(fs.existsSync(filePath)).toBe(false); // orphan cleaned up
  });

  test('rejects a missing file with 400', async () => {
    await expect(
      documentsService.upload(1, 1, undefined as unknown as Express.Multer.File),
    ).rejects.toThrow('A file is required');
  });
});

// ---------------------------------------------------------------------------
// list — authorization through Application Management ports
// ---------------------------------------------------------------------------
describe('list', () => {
  const safeRow = row();

  test('students must own the application (ownership port is used)', async () => {
    mockOwnership.mockResolvedValue({ id: 1 } as any);
    mockListByApp.mockResolvedValue([safeRow] as any);

    const docs = await documentsService.list(1, 1, 'student');

    expect(mockOwnership).toHaveBeenCalledWith(1, 1);
    expect(mockGetById).not.toHaveBeenCalled();
    expect(docs).toHaveLength(1);
    expect(docs[0]).not.toHaveProperty('stored_name');
  });

  test('a non-owner student gets 404 and no rows are read', async () => {
    mockOwnership.mockRejectedValue(new AppError('Application not found', 404));

    await expect(documentsService.list(1, 2, 'student')).rejects.toThrow(
      'Application not found',
    );
    expect(mockListByApp).not.toHaveBeenCalled();
  });

  test('registrars list any existing application via getById', async () => {
    mockGetById.mockResolvedValue({ id: 1 } as any);
    mockListByApp.mockResolvedValue([safeRow] as any);

    const docs = await documentsService.list(1, 9, 'registrar');

    expect(mockGetById).toHaveBeenCalledWith(1);
    expect(mockOwnership).not.toHaveBeenCalled();
    expect(docs).toHaveLength(1);
  });

  test('registrars get 404 for a nonexistent application', async () => {
    mockGetById.mockRejectedValue(new AppError('Application not found', 404));

    await expect(documentsService.list(999, 9, 'registrar')).rejects.toThrow(
      'Application not found',
    );
    expect(mockListByApp).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// resolveDownload — document access and filesystem path safety
// ---------------------------------------------------------------------------
describe('resolveDownload', () => {
  test('404 when the document does not exist', async () => {
    mockFindById.mockResolvedValue(null);

    await expect(documentsService.resolveDownload(42, 1, 'student')).rejects.toThrow(
      'Document not found',
    );
    expect(mockOwnership).not.toHaveBeenCalled();
  });

  test('students can only download documents of their own application', async () => {
    mockFindById.mockResolvedValue(row({ application_id: 7 }) as any);
    mockOwnership.mockRejectedValue(new AppError('Application not found', 404));

    await expect(documentsService.resolveDownload(1, 2, 'student')).rejects.toThrow(
      'Application not found',
    );
    expect(mockOwnership).toHaveBeenCalledWith(7, 2);
  });

  test('the owner student gets a verified storage path', async () => {
    const filePath = await writeFixture('unit-download.pdf', PDF_BYTES);
    fixtures.push(filePath);
    mockFindById.mockResolvedValue(
      row({ stored_name: path.basename(filePath) }) as any,
    );
    mockOwnership.mockResolvedValue({ id: 1 } as any);

    const { document, storagePath } = await documentsService.resolveDownload(
      1,
      1,
      'student',
    );

    expect(storagePath).toBe(filePath);
    expect(document).not.toHaveProperty('stored_name');
  });

  test('registrars download without the ownership check', async () => {
    const filePath = await writeFixture('unit-reg-download.pdf', PDF_BYTES);
    fixtures.push(filePath);
    mockFindById.mockResolvedValue(
      row({ stored_name: path.basename(filePath) }) as any,
    );

    const { storagePath } = await documentsService.resolveDownload(1, 9, 'registrar');

    expect(storagePath).toBe(filePath);
    expect(mockOwnership).not.toHaveBeenCalled();
  });

  test('a stored_name containing a path never escapes the upload directory', async () => {
    mockFindById.mockResolvedValue(row({ stored_name: '../evil.pdf' }) as any);
    mockOwnership.mockResolvedValue({ id: 1 } as any);

    await expect(documentsService.resolveDownload(1, 1, 'student')).rejects.toThrow(
      'Document not found',
    );
  });

  test('404 when the row exists but the file is missing on disk', async () => {
    mockFindById.mockResolvedValue(row({ stored_name: 'gone-never-written.pdf' }) as any);
    mockOwnership.mockResolvedValue({ id: 1 } as any);

    await expect(documentsService.resolveDownload(1, 1, 'student')).rejects.toThrow(
      'Document file not found',
    );
  });
});

// ---------------------------------------------------------------------------
// buildStoragePath — traversal guards
// ---------------------------------------------------------------------------
describe('buildStoragePath', () => {
  test('resolves a plain stored name inside the upload directory', () => {
    expect(buildStoragePath('abc123.pdf')).toBe(
      path.join(config.uploadDir, 'abc123.pdf'),
    );
  });

  test.each([
    ['../etc/passwd'],
    ['sub/dir/file.pdf'],
    [''],
    ['..'],
    ['a/../../b.pdf'],
  ])('rejects %j with 404', (bad) => {
    expect(() => buildStoragePath(bad)).toThrow('Document not found');
    try {
      buildStoragePath(bad);
      fail('expected AppError');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as unknown as AppError).statusCode).toBe(404);
    }
  });
});

// ---------------------------------------------------------------------------
// listByApplication — public component port (no authorization inside)
// ---------------------------------------------------------------------------
describe('listByApplication (component port)', () => {
  test('returns safe document metadata without any authorization check', async () => {
    mockListByApp.mockResolvedValue([row()] as any);

    const docs = await listByApplication(3);

    expect(mockListByApp).toHaveBeenCalledWith(3);
    expect(mockOwnership).not.toHaveBeenCalled();
    expect(mockGetById).not.toHaveBeenCalled();
    expect(docs[0]).not.toHaveProperty('stored_name');
  });
});

// ---------------------------------------------------------------------------
// documentFileFilter — Multer file filter (plan exit criterion)
// ---------------------------------------------------------------------------
describe('documentFileFilter', () => {
  function runFilter(originalname: string, mimetype: string) {
    let error: Error | null = null;
    let accepted = false;
    documentFileFilter(
      {} as Express.Request,
      { originalname, mimetype } as Express.Multer.File,
      (err, accept) => {
        error = err;
        accepted = accept === true;
      },
    );
    return { error, accepted };
  }

  test.each([
    ['transcript.pdf', 'application/pdf'],
    ['photo.jpg', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg'],
    ['scan.PNG', 'image/png'],
  ])('accepts %s (%s)', (name, type) => {
    const { error, accepted } = runFilter(name, type);
    expect(error).toBeNull();
    expect(accepted).toBe(true);
  });

  test.each([
    ['notes.txt', 'text/plain'], // extension not allow-listed
    ['archive.zip', 'application/zip'],
    ['noextension', 'application/pdf'],
    ['report.pdf', 'image/png'], // claimed MIME does not match extension
    ['photo.png', 'application/pdf'],
    ['photo.jpg', 'image/png'],
  ])('rejects %s (%s)', (name, type) => {
    const { error, accepted } = runFilter(name, type);
    expect(error).toBeInstanceOf(AppError);
    expect((error as unknown as AppError).statusCode).toBe(400);
    expect(accepted).toBe(false);
  });
});
