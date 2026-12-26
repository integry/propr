import assert from 'node:assert/strict';
import { after, mock, test, type TestContext } from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { AttachmentContentValidationError } from '../../core/src/services/attachmentContentValidation.js';
import { AttachmentService, type Attachment } from '../../core/src/services/attachmentService.js';
import { closeConnection } from '../../core/src/db/connection.js';
import { createAttachmentUploader } from '../routes/attachmentUpload.js';
import { inlineAttachmentDisposition } from '../routes/attachmentDisposition.js';
import { wrapAttachmentUploadMiddleware } from '../routes/attachmentUploadFilter.js';

// Exercise the real planner download handler with the real storage service but
// without importing the entire worker entrypoint or accessing any live DB.
await mock.module('@propr/core', { namedExports: { AttachmentContentValidationError, AttachmentService, parseExistingContextConfig: () => undefined } });
const { createGetAttachmentContentHandler } = await import('../routes/plannerHelpers/handlers/attachmentHandlers.js');
after(async () => closeConnection());

const NAMES = ['ascii.txt', 'Résumé.txt', '日本.txt', '🧪 review.txt', 'RÃ©sumÃ©.txt', '日本 (100%).txt', `${'日'.repeat(90)}.txt`];
const CONTENT = 'synthetic attachment content\n';

function dispositionName(header: string | null): string {
  assert.ok(header);
  assert.match(header, /^inline; filename="(?:[^"\\]|\\.)*"; filename\*=UTF-8''/);
  assert.match(header, /^[\x20-\x7e]+$/);
  const encoded = /filename\*=UTF-8''(.*)$/.exec(header)?.[1];
  assert.ok(encoded);
  return decodeURIComponent(encoded);
}

test('inline disposition preserves ordinary ASCII and Unicode display names using safe RFC 8187 encoding', () => {
  assert.equal(inlineAttachmentDisposition('ascii.txt'), 'inline; filename="ascii.txt"; filename*=UTF-8\'\'ascii.txt');
  for (const original of [...NAMES, "O'Connor (notes).txt", '50%.txt']) {
    assert.equal(dispositionName(inlineAttachmentDisposition(original)), original);
  }
  assert.match(inlineAttachmentDisposition("O'Connor (notes).txt"), /filename\*=UTF-8''O%27Connor%20%28notes%29\.txt$/);
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'propr-attachment-filename-'));
  const tempRoot = join(root, 'uploads'), storageRoot = join(root, 'storage');
  await mkdir(tempRoot);
  const draftId = randomUUID(), saved: Attachment[] = [];
  const upload = createAttachmentUploader(tempRoot);
  const app = express();
  // Production bounds every /api route the same way; the budget is far above what a test sends.
  app.use(rateLimit({ windowMs: 60_000, limit: 600 }));
  async function save(req: Request, res: Response) {
    const files = req.file ? [req.file] : Array.isArray(req.files) ? req.files : [];
    const attachments = await Promise.all(files.map(file => AttachmentService.processUpload(file, draftId, {
      tempRoot, storageRoot, persistAttachment: async (_id, attachment) => { saved.push(attachment); },
    })));
    res.json(attachments.map(({ id, originalName }) => ({ id, originalName })));
  }
  app.post('/planner', wrapAttachmentUploadMiddleware(upload.single('file')), save);
  // The goal, task submission and automation routes share this same array
  // middleware, rather than a separate parser or post-processing decoder.
  app.post('/shared', upload.array('files', 10), save);
  app.get('/planner/:id/attachment/:attachmentId', (req, res, next) => {
    Object.assign(req, { user: { id: 'fixture-owner' } });
    next();
  }, createGetAttachmentContentHandler({ verifyOwnership: async () => ({ authorized: true, draft: { attachments: saved } }) }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const bound = app.listen(0, '127.0.0.1', () => resolve(bound));
    bound.once('error', reject);
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (endpoint: string, names: string[]) => {
    const form = new FormData();
    for (const name of names) form.append(endpoint === 'planner' ? 'file' : 'files', new Blob([CONTENT], { type: 'text/plain' }), name);
    const response = await fetch(`${base}/${endpoint}`, { method: 'POST', body: form });
    assert.equal(response.status, 200);
    return await response.json() as Array<{ id: string; originalName: string }>;
  };
  async function download(entry: { id: string; originalName: string }) {
    const response = await fetch(`${base}/planner/${draftId}/attachment/${entry.id}`);
    assert.equal(response.status, 200);
    assert.equal(dispositionName(response.headers.get('content-disposition')), entry.originalName);
    assert.equal(await response.text(), CONTENT);
    const record = saved.find(attachment => attachment.id === entry.id);
    assert.equal(record?.originalName, entry.originalName);
    assert.equal(await readFile(record!.storedPath, 'utf8'), CONTENT);
  }
  return { base, post, download, tempRoot };
}

test('real browser-style FormData names survive planner and shared multi-upload storage and download', async t => {
  const f = await fixture(t);
  for (const name of NAMES) {
    const [entry] = await f.post('planner', [name]);
    assert.equal(entry.originalName, name);
    await f.download(entry);
  }
  const entries = await f.post('shared', NAMES);
  assert.deepEqual(entries.map(entry => entry.originalName), NAMES);
  for (const entry of entries) await f.download(entry);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

test('explicit multipart filename charsets are decoded exactly once, with safe replacement for a legacy raw non-UTF-8 name', async t => {
  const f = await fixture(t);
  // Small ordinary synthetic names, including a literal mojibake-looking
  // Unicode name that must never be guessed at and decoded a second time.
  const normal = '日本.txt', alreadyUtf8 = 'RÃ©sumÃ©.txt';
  const boundary = 'propr-filename-fixture';
  async function rawUpload(parameters: Buffer, expected: string) {
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; `), parameters,
      Buffer.from(`\r\nContent-Type: text/plain\r\n\r\n${CONTENT}\r\n--${boundary}--\r\n`),
    ]);
    const response = await fetch(`${f.base}/planner`, { method: 'POST', body: new Uint8Array(body), headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` } });
    assert.equal(response.status, 200);
    const [entry] = await response.json() as Array<{ id: string; originalName: string }>;
    assert.equal(entry.originalName, expected);
    await f.download(entry);
  }
  await rawUpload(Buffer.from(`filename="${normal}"`, 'utf8'), normal);
  for (const name of [normal, alreadyUtf8]) {
    await rawUpload(Buffer.from(`filename="fallback.txt"; filename*=UTF-8''${encodeURIComponent(name)}`), name);
  }
  await rawUpload(Buffer.from("filename=\"fallback.txt\"; filename*=iso-8859-1''R%E9sum%E9.txt"), 'Résumé.txt');
  // An old non-browser sender supplying Latin-1 bytes without a charset cannot
  // be decoded losslessly under the browser UTF-8 convention. Busboy emits
  // replacement characters, not an unsafe header or an exception.
  await rawUpload(Buffer.from('filename="Résumé.txt"', 'latin1'), 'R�sum�.txt');
  assert.deepEqual(await readdir(f.tempRoot), []);
});
