import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';
import fs from 'fs-extra';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import { createUploadAttachmentHandler } from '../routes/plannerHelpers/handlers/attachmentHandlers.js';
import { AttachmentService, closeConnection, type Attachment, type MulterFile } from '@propr/core';

const DRAFT_ID = '7394af2d-aa90-4c3c-aa1d-12cbbb477a63';

after(async () => closeConnection());

function uploadedFile(filePath: string): MulterFile {
  return {
    fieldname: 'file',
    originalname: 'notes.txt',
    encoding: '7bit',
    mimetype: 'text/plain',
    size: 5,
    destination: join(filePath, '..'),
    filename: 'upload',
    path: filePath,
  };
}

function responseRecorder(): { response: Response; status: () => number; body: () => unknown } {
  let statusCode = 200;
  let body: unknown;
  const response = {
    status(code: number) { statusCode = code; return this; },
    json(payload: unknown) { body = payload; return this; },
  } as unknown as Response;
  return { response, status: () => statusCode, body: () => body };
}

test('upload handler removes Multer files rejected before attachment processing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-upload-cleanup-'));
  try {
    for (const [draftId, authorized, expectedStatus] of [
      ['invalid', true, 400],
      [DRAFT_ID, false, 403],
    ] as const) {
      const tempPath = join(root, `upload-${expectedStatus}`);
      writeFileSync(tempPath, 'notes');
      const req = {
        params: { id: draftId },
        user: { id: 'user-1' },
        file: uploadedFile(tempPath),
      } as unknown as FlatRequest;
      const recorder = responseRecorder();
      const handler = createUploadAttachmentHandler({
        tempRoot: root,
        verifyOwnership: async () => authorized
          ? { authorized: true }
          : { authorized: false, status: 403, error: 'Forbidden' },
      });

      await handler(req, recorder.response);

      assert.equal(recorder.status(), expectedStatus);
      assert.equal(existsSync(tempPath), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Keep the actual service and its cleanup, changing only the fixture storage
 * root and persistence destination to avoid touching real draft data. */
function isolatedUploadHandler(t: import('node:test').TestContext, root: string, persistAttachment: (draftId: string, attachment: Attachment) => Promise<void>) {
  const processUpload = AttachmentService.processUpload.bind(AttachmentService);
  t.mock.method(AttachmentService, 'processUpload', (file: MulterFile, draftId: string, options: Parameters<typeof processUpload>[2]) =>
    processUpload(file, draftId, { ...options, storageRoot: join(root, 'storage'), persistAttachment }));
  const handler = createUploadAttachmentHandler({ tempRoot: root, verifyOwnership: async () => ({ authorized: true }) });
  const tempPath = join(root, 'upload');
  const draftDir = join(root, 'storage', DRAFT_ID);
  return { draftDir, tempPath, async upload(file: MulterFile) {
    const recorder = responseRecorder();
    await handler({ params: { id: DRAFT_ID }, user: { id: 'user-1' }, file } as unknown as FlatRequest, recorder.response);
    return recorder;
  } };
}

async function tinyPng(): Promise<Buffer> {
  return sharp({ create: { width: 2, height: 2, channels: 3, background: '#c0ffee' } }).png().toBuffer();
}

test('planner upload rejects empty or non-image bytes labeled as an image, but stores a valid tiny image', async t => {
  const root = mkdtempSync(join(tmpdir(), 'propr-image-upload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const persisted: Attachment[] = [];
  const fixture = isolatedUploadHandler(t, root, async (draftId, attachment) => {
    assert.equal(draftId, DRAFT_ID);
    assert.equal(existsSync(fixture.tempPath), false, 'remove temporary image before publishing metadata');
    persisted.push(attachment);
  });
  for (const [originalname, mimetype, bytes] of [
    ['empty.png', 'image/png', Buffer.alloc(0)],
    ['notes.jpg', 'image/jpeg', Buffer.from('ordinary notes, not an image')],
    ['notes.png', 'text/plain', Buffer.from('ordinary notes, not an image')],
  ] as const) {
    writeFileSync(fixture.tempPath, bytes);
    const response = await fixture.upload({ ...uploadedFile(fixture.tempPath), originalname, mimetype, size: bytes.length });
    assert.equal(response.status(), 400);
    assert.deepEqual(response.body(), { error: 'The uploaded image could not be read or exceeds the supported image limits. Please reattach a valid image.' });
    assert.equal(existsSync(fixture.tempPath), false);
    assert.deepEqual(readdirSync(fixture.draftDir), []);
    assert.deepEqual(persisted, []);
  }
  // The actual original image pipeline still creates a bounded WebP attachment.
  const bytes = await tinyPng();
  writeFileSync(fixture.tempPath, bytes);
  const response = await fixture.upload({ ...uploadedFile(fixture.tempPath), originalname: 'tiny.png', mimetype: 'image/png', size: bytes.length });
  assert.equal(response.status(), 200);
  assert.equal(persisted.length, 1);
  assert.deepEqual(response.body(), persisted[0]);
  assert.equal(persisted[0].mimeType, 'image/webp');
  assert.equal(persisted[0].type, 'image');
  assert.equal(persisted[0].originalName, 'tiny.png');
  const content = await AttachmentService.getAttachmentContent(persisted[0].storedPath);
  const image = await sharp(content).metadata();
  assert.deepEqual([image.format, image.width, image.height], ['webp', 2, 2]);
  assert.equal(persisted[0].size, content.length);
  assert.equal(readdirSync(fixture.draftDir).length, 1);
  assert.equal(existsSync(fixture.tempPath), false);
});

test('planner upload keeps read, storage write and persistence failures as generic server errors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'propr-image-upload-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let persisted = 0;
  const fixture = isolatedUploadHandler(t, root, async () => {
    persisted++;
    throw new Error('Unsupported database write operation');
  });
  const bytes = await tinyPng();
  const file = { ...uploadedFile(fixture.tempPath), originalname: 'tiny.png', mimetype: 'image/png', size: bytes.length };
  // Missing Multer input is an IO fault, not malformed client bytes.
  const missing = await fixture.upload(file);
  assert.equal(missing.status(), 500);
  assert.deepEqual(missing.body(), { error: 'Failed to process attachment' });
  assert.equal(persisted, 0);
  // The preexisting word-based status matcher would have treated this storage
  // failure as a 400 even though a valid image reached the write phase.
  writeFileSync(fixture.tempPath, bytes);
  const write = t.mock.method(fs, 'writeFile', async () => { throw Object.assign(new Error('Unsupported storage operation'), { code: 'ENOSPC' }); });
  try {
    const failed = await fixture.upload(file);
    assert.equal(failed.status(), 500);
    assert.deepEqual(failed.body(), { error: 'Failed to process attachment' });
    assert.equal(persisted, 0);
    assert.equal(existsSync(fixture.tempPath), false);
    assert.deepEqual(readdirSync(fixture.draftDir), []);
  } finally { write.mock.restore(); }
  writeFileSync(fixture.tempPath, bytes);
  const database = await fixture.upload(file);
  assert.equal(database.status(), 500);
  assert.deepEqual(database.body(), { error: 'Failed to process attachment' });
  assert.equal(persisted, 1);
  assert.equal(existsSync(fixture.tempPath), false);
  assert.deepEqual(readdirSync(fixture.draftDir), []);
});

test('planner retains intentional text-content rejection messages as HTTP 400', async t => {
  const root = mkdtempSync(join(tmpdir(), 'propr-text-upload-rejection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = isolatedUploadHandler(t, root, async () => assert.fail('must not save oversized text'));
  writeFileSync(fixture.tempPath, 'x'.repeat(100_001));
  const result = await fixture.upload({ ...uploadedFile(fixture.tempPath), size: 100_001 });
  assert.equal(result.status(), 400);
  assert.deepEqual(result.body(), { error: 'Text files over 100000 characters are not supported for plan generation. Shorten the attachment before uploading it.' });
  assert.equal(existsSync(fixture.tempPath), false);
  assert.deepEqual(readdirSync(fixture.draftDir), []);
});

test('attachment processing removes temporary and final files when persistence fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-upload-cleanup-'));
  const tempPath = join(root, 'upload');
  const storageRoot = join(root, 'storage');
  writeFileSync(tempPath, 'notes');
  try {
    await assert.rejects(
      AttachmentService.processUpload(uploadedFile(tempPath), DRAFT_ID, {
        storageRoot,
        tempRoot: root,
        persistAttachment: async () => { throw new Error('database write failed'); },
      }),
      /database write failed/,
    );

    assert.equal(existsSync(tempPath), false);
    const draftDir = join(storageRoot, DRAFT_ID);
    assert.deepEqual(existsSync(draftDir) ? readdirSync(draftDir) : [], []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('temporary cleanup refuses paths outside its configured root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-upload-root-'));
  const outsideRoot = mkdtempSync(join(tmpdir(), 'propr-upload-outside-'));
  const outsidePath = join(outsideRoot, 'upload');
  writeFileSync(outsidePath, 'notes');
  try {
    await assert.rejects(
      AttachmentService.removeTemporaryUpload(outsidePath, root),
      /outside the configured upload directory/,
    );
    assert.equal(existsSync(outsidePath), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('temporary cleanup rejects dot-segment paths that resolve above its root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-upload-root-'));
  const uploadRoot = join(root, 'uploads');
  const markerPath = join(root, 'marker');
  writeFileSync(markerPath, 'keep');
  try {
    await assert.rejects(
      AttachmentService.removeTemporaryUpload(join(uploadRoot, '..'), uploadRoot),
      /outside the configured upload directory/,
    );
    assert.equal(existsSync(markerPath), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('attachment processing rejects path-like draft IDs and still cleans its temp file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-upload-cleanup-'));
  const tempPath = join(root, 'upload');
  writeFileSync(tempPath, 'notes');
  try {
    await assert.rejects(
      AttachmentService.processUpload(uploadedFile(tempPath), '../../escape', {
        storageRoot: join(root, 'storage'),
        tempRoot: root,
        persistAttachment: async () => undefined,
      }),
      /valid UUID/,
    );
    assert.equal(existsSync(tempPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('plan import preserves text attachments and rejects files that would be truncated', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-plan-upload-'));
  const tempPath = join(root, 'upload');
  const storageRoot = join(root, 'storage');
  const source = '# Export\n\n1. Add command\n2. Write docs (after #1)\n';
  const file = { ...uploadedFile(tempPath), originalname: 'epic.md', mimetype: 'text/markdown' };
  let saved = 0;
  const options = { storageRoot, tempRoot: root, planImport: true, persistAttachment: async () => { saved++; } };
  try {
    writeFileSync(tempPath, source);
    const attachment = await AttachmentService.processUpload(file, DRAFT_ID, options);
    assert.equal(attachment.type, 'text');
    assert.equal((await AttachmentService.getAttachmentContent(attachment.storedPath)).toString('utf8'), source);

    writeFileSync(tempPath, 'x'.repeat(100_001));
    await assert.rejects(AttachmentService.processUpload(file, DRAFT_ID, options), /not supported for plan import/);
    assert.equal(saved, 1);
    assert.equal(existsSync(tempPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('normal planner uploads reject an oversized Markdown specification instead of storing a truncated requirement', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-plan-upload-size-'));
  const tempPath = join(root, 'upload');
  try {
    writeFileSync(tempPath, 'x'.repeat(100_001));
    await assert.rejects(AttachmentService.processUpload(
      { ...uploadedFile(tempPath), originalname: 'requirements.md', mimetype: 'text/markdown' }, DRAFT_ID,
      { tempRoot: root, storageRoot: root, fullTextRequired: true, persistAttachment: async () => assert.fail('must not save a partial upload') },
    ), /not supported for plan generation/);
    assert.equal(existsSync(tempPath), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('planner rejects malformed UTF-8 bytes before saving or publishing attachment metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'propr-plan-upload-utf8-'));
  const tempPath = join(root, 'upload');
  try {
    for (const options of [{ fullTextRequired: true }, { planImport: true }]) {
      writeFileSync(tempPath, Buffer.from([0x61, 0xc3, 0x28, 0x62]));
      await assert.rejects(AttachmentService.processUpload(uploadedFile(tempPath), DRAFT_ID, {
        ...options, tempRoot: root, storageRoot: root, persistAttachment: async () => assert.fail('must not save corrupted text'),
      }), /UTF-8.*reattach/);
      assert.equal(existsSync(tempPath), false);
      assert.deepEqual(readdirSync(join(root, DRAFT_ID)), []);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
