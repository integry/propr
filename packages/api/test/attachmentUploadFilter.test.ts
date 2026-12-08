import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import {
  resolveAllowedAttachmentMimeType,
  validateAttachmentUpload,
  wrapAttachmentUploadMiddleware,
} from '../routes/attachmentUploadFilter.js';

test('accepts Markdown and allowed text files when browsers send generic or alias MIME types', () => {
  assert.equal(resolveAllowedAttachmentMimeType('epic.md', 'text/markdown'), 'text/markdown');
  assert.equal(resolveAllowedAttachmentMimeType('epic.md', 'text/markdown; charset=utf-8'), 'text/markdown');
  assert.equal(resolveAllowedAttachmentMimeType('epic.md', 'text/x-markdown'), 'text/markdown');
  assert.equal(resolveAllowedAttachmentMimeType('epic.md', 'application/octet-stream'), 'text/markdown');
  assert.equal(resolveAllowedAttachmentMimeType('epic.md', ''), 'text/markdown');
  assert.equal(resolveAllowedAttachmentMimeType('notes.txt', 'application/octet-stream'), 'text/plain');
  assert.equal(resolveAllowedAttachmentMimeType('debug.log', 'application/octet-stream'), 'text/plain');
  assert.equal(resolveAllowedAttachmentMimeType('data.csv', 'application/octet-stream'), 'text/csv');
  assert.equal(resolveAllowedAttachmentMimeType('config.json', 'application/octet-stream'), 'application/json');

  const mdCheck = validateAttachmentUpload({ originalname: 'playwright-e2e-epic.md', mimetype: 'application/octet-stream' });
  assert.deepEqual(mdCheck, { valid: true, normalizedMimeType: 'text/markdown' });
});

test('rejects unsupported extensions, disallowed MIME types, and unsafe filenames with clear messages', () => {
  const exe = validateAttachmentUpload({ originalname: 'tool.exe', mimetype: 'application/octet-stream' });
  assert.equal(exe.valid, false);
  if (!exe.valid) assert.match(exe.error, /Unsupported file type "\.exe"/);

  const disguisedMd = validateAttachmentUpload({ originalname: 'plan.md', mimetype: 'application/x-executable' });
  assert.equal(disguisedMd.valid, false);
  if (!disguisedMd.valid) assert.match(disguisedMd.error, /Unsupported file MIME type "application\/x-executable"/);

  const binaryNoExt = validateAttachmentUpload({ originalname: 'payload', mimetype: 'application/octet-stream' });
  assert.equal(binaryNoExt.valid, false);

  const traversal = validateAttachmentUpload({ originalname: '../secret.md', mimetype: 'text/markdown' });
  assert.deepEqual(traversal, { valid: false, error: 'Invalid filename' });

  const tooLong = validateAttachmentUpload({ originalname: `${'a'.repeat(253)}.md`, mimetype: 'text/markdown' });
  assert.deepEqual(tooLong, { valid: false, error: 'Filename is too long (max 255 characters)' });
});

test('wrapAttachmentUploadMiddleware converts Multer and fileFilter errors into HTTP 400 responses', async () => {
  const invoke = async (middleware: RequestHandler): Promise<{ status?: number; body?: unknown; nextCalled: boolean }> => {
    let status: number | undefined;
    let body: unknown;
    let nextCalled = false;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    } as unknown as Response;

    const wrapped = wrapAttachmentUploadMiddleware(middleware);
    wrapped({} as Request, res, () => { nextCalled = true; });
    await new Promise(resolve => setImmediate(resolve));
    return { status, body, nextCalled };
  };

  const rejected = await invoke((_req, _res, cb) => cb(new Error('Unsupported file type ".exe".')));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.nextCalled, false);
  assert.deepEqual(rejected.body, { error: 'Unsupported file type ".exe".' });

  const tooLarge = await invoke((_req, _res, cb) => cb(new multer.MulterError('LIMIT_FILE_SIZE')));
  assert.equal(tooLarge.status, 400);
  assert.deepEqual(tooLarge.body, { error: 'File is too large (max 10 MB)' });

  const passed = await invoke((_req, _res, cb) => cb());
  assert.equal(passed.status, undefined);
  assert.equal(passed.nextCalled, true);
});
