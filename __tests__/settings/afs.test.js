import { jest, describe, test, expect, beforeEach } from '@jest/globals';
import { answer, mockDatabase, mockRequest, mockResponse } from '../helpers/http.js';
import { ADMIN } from '../helpers/members.js';

// Settings > AFS (src/afs/controller.js). The database and the file storage are
// mocks: nothing is written anywhere.
const db = mockDatabase();
const storage = {
  BUCKETS: { legalDocuments: 'legal-documents' },
  assertValidUpload: jest.fn(),
  safeOriginalName: (name) => String(name || 'document').replace(/[^\w.\- ]+/g, '_') || 'document',
  uploadFile: jest.fn(async () => 'local://legal-documents/afs/abc.pdf'),
  removeFile: jest.fn(async () => {}),
  sendStoredFile: jest.fn(async () => true),
};
jest.unstable_mockModule('../../src/config/db.js', () => db.module);
jest.unstable_mockModule('../../src/services/storage.js', () => storage);
const { deleteStatement, downloadStatement, listStatements, parseAfsYear, updateStatement, uploadStatement } = await import('../../src/afs/controller.js');
const { todayDateOnly } = await import('../../src/utils/dates.js');

const thisYear = Number(todayDateOnly().slice(0, 4));
const PDF = { originalname: 'AFS 2025 signed.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.7'), size: 8 };
const saved = (changes = {}) => ({ id: 7, year: 2025, title: 'AFS 2025 signed', fileName: 'AFS 2025 signed.pdf', mimeType: 'application/pdf', fileSize: '8', uploadedAt: '2026-12-24T01:00:00Z', uploadedBy: 'Treasurer', ...changes });
const clientCalls = (text) => db.client.query.mock.calls.filter(([sql]) => String(sql).includes(text));
const auditOf = () => clientCalls('INSERT INTO audit_logs')[0]?.[1];

beforeEach(() => {
  jest.clearAllMocks();
  answer(db.client.query, [
    ['INSERT INTO audited_financial_statements', { rows: [{ id: 7 }] }],
    ['FOR UPDATE', { rows: [{ id: 7, year: 2025, title: 'AFS 2025 signed', stored_file_path: 'local://legal-documents/afs/abc.pdf' }] }],
    ['SET deleted_at', { rows: [{ id: 7, year: 2025, title: 'AFS 2025 signed', stored_file_path: 'local://legal-documents/afs/abc.pdf' }] }],
    ['FROM audited_financial_statements a WHERE a.id', { rows: [saved()] }],
  ]);
});

describe('The year of an AFS (parseAfsYear)', () => {
  test('takes 2000 up to this year, as a number or text', () => {
    expect(parseAfsYear('2025')).toBe(2025);
    expect(parseAfsYear(2000)).toBe(2000);
    expect(parseAfsYear(String(thisYear))).toBe(thisYear);
  });

  test('refuses a year in the future, before 2000, or that is not a year', () => {
    for (const value of [thisYear + 1, 1999, 'abc', '', undefined, 2025.5]) {
      expect(() => parseAfsYear(value)).toThrow(`Choose a year from 2000 to ${thisYear}.`);
    }
  });
});

describe('Uploading an AFS file (uploadStatement)', () => {
  test('stores the file under afs/ and saves it with its year and title', async () => {
    const res = mockResponse();
    await uploadStatement(Object.assign(mockRequest({ user: ADMIN, body: { year: '2025', title: 'Audited Financial Statement' } }), { file: PDF }), res);
    expect(storage.uploadFile).toHaveBeenCalledWith({ bucket: 'legal-documents', folder: 'afs', file: PDF });
    const [, params] = clientCalls('INSERT INTO audited_financial_statements')[0];
    expect(params.slice(0, 6)).toEqual([2025, 'Audited Financial Statement', 'AFS 2025 signed.pdf', 'local://legal-documents/afs/abc.pdf', 'application/pdf', 8]);
    expect(params[6]).toBe(ADMIN.id);
    expect(auditOf()).toContain('AFS_UPLOADED');
    expect(res.statusCode).toBe(201);
    expect(res.body.data).toMatchObject({ id: 7, year: 2025, fileSize: 8 });
  });

  test('a blank title is the file name without its extension', async () => {
    await uploadStatement(Object.assign(mockRequest({ user: ADMIN, body: { year: '2025', title: '  ' } }), { file: PDF }), mockResponse());
    expect(clientCalls('INSERT INTO audited_financial_statements')[0][1][1]).toBe('AFS 2025 signed');
  });

  test('a wrong year is refused before anything is stored', async () => {
    await expect(uploadStatement(Object.assign(mockRequest({ user: ADMIN, body: { year: String(thisYear + 1) } }), { file: PDF }), mockResponse()))
      .rejects.toMatchObject({ status: 400 });
    expect(storage.uploadFile).not.toHaveBeenCalled();
  });

  test('when saving fails, the stored file is removed again', async () => {
    answer(db.client.query, [['INSERT INTO audited_financial_statements', new Error('database down')]]);
    await expect(uploadStatement(Object.assign(mockRequest({ user: ADMIN, body: { year: '2024' } }), { file: PDF }), mockResponse())).rejects.toThrow('database down');
    expect(storage.removeFile).toHaveBeenCalledWith('local://legal-documents/afs/abc.pdf');
  });
});

describe('Listing, opening, changing and deleting', () => {
  test('the list can be narrowed to one year', async () => {
    const res = mockResponse();
    answer(db.module.query, [['FROM audited_financial_statements a', { rows: [saved()] }]]);
    await listStatements(mockRequest({ user: ADMIN, query: { year: '2025' } }), res);
    expect(db.module.query.mock.calls[0][1]).toEqual([2025]);
    expect(res.body.data[0].fileSize).toBe(8);
    await listStatements(mockRequest({ user: ADMIN }), mockResponse());
    expect(db.module.query.mock.calls[1][1]).toEqual([null]);
  });

  test('a file that is gone answers 404', async () => {
    await expect(downloadStatement(mockRequest({ user: ADMIN, params: { id: '9' } }), mockResponse())).rejects.toMatchObject({ status: 404 });
    expect(storage.sendStoredFile).not.toHaveBeenCalled();
  });

  test('changing the title and year is written to the audit log', async () => {
    const res = mockResponse();
    await updateStatement(mockRequest({ user: ADMIN, params: { id: '7' }, body: { title: 'Notes to FS', year: 2024 } }), res);
    expect(clientCalls('UPDATE audited_financial_statements SET title')[0][1]).toEqual([7, 'Notes to FS', 2024]);
    expect(auditOf()).toContain('AFS_UPDATED');
    await expect(updateStatement(mockRequest({ user: ADMIN, params: { id: '7' }, body: { title: ' ' } }), mockResponse())).rejects.toThrow('Enter the title of the file.');
  });

  test('deleting removes the stored file', async () => {
    const res = mockResponse();
    await deleteStatement(mockRequest({ user: ADMIN, params: { id: '7' } }), res);
    expect(auditOf()).toContain('AFS_DELETED');
    expect(storage.removeFile).toHaveBeenCalledWith('local://legal-documents/afs/abc.pdf');
    expect(res.body.success).toBe(true);
  });
});
