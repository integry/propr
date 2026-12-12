import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import {
  AttachmentUploadRejectedError,
  resolveAllowedAttachmentMimeType,
  validateAttachmentUpload,
  wrapAttachmentUploadMiddleware,
} from '../routes/attachmentUploadFilter.js';
import { describeApiError } from '../apiErrorBoundary.js';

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

test('wrapAttachmentUploadMiddleware converts Multer and fileFilter errors into HTTP 400 responses', () => {
  const invoke = (middleware: RequestHandler): { status?: number; body?: unknown; nextCalled: boolean; nextError?: unknown } => {
    let status: number | undefined;
    let body: unknown;
    let nextCalled = false;
    let nextError: unknown;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    } as unknown as Response;

    const wrapped = wrapAttachmentUploadMiddleware(middleware);
    wrapped({} as Request, res, (err?: unknown) => { nextCalled = true; nextError = err; });
    // The 400 response is sent synchronously from the Multer callback.
    return { status, body, nextCalled, nextError };
  };

  const rejected = invoke((_req, _res, cb) => cb(new AttachmentUploadRejectedError('Unsupported file type ".exe".')));
  assert.equal(rejected.status, 400);
  assert.equal(rejected.nextCalled, false);
  assert.deepEqual(rejected.body, { error: 'Unsupported file type ".exe".' });

  const tooLarge = invoke((_req, _res, cb) => cb(new multer.MulterError('LIMIT_FILE_SIZE')));
  assert.equal(tooLarge.status, 400);
  assert.deepEqual(tooLarge.body, { error: 'File is too large (max 10 MB)' });

  const unexpectedField = invoke((_req, _res, cb) => cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'other')));
  assert.equal(unexpectedField.status, 400);
  assert.deepEqual(unexpectedField.body, { error: 'Unexpected file field' });

  const passed = invoke((_req, _res, cb) => cb());
  assert.equal(passed.status, undefined);
  assert.equal(passed.nextCalled, true);
  assert.equal(passed.nextError, undefined);
});

test('wrapAttachmentUploadMiddleware forwards unexpected upload failures to the server error boundary', () => {
  const invoke = (error: unknown): { status?: number; body?: unknown; nextError?: unknown } => {
    let status: number | undefined;
    let body: unknown;
    let nextError: unknown;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    } as unknown as Response;
    const wrapped = wrapAttachmentUploadMiddleware((_req, _res, cb) => cb(error));
    wrapped({} as Request, res, (err?: unknown) => { nextError = err; });
    return { status, body, nextError };
  };

  // A disk-storage write failure (e.g. temp_uploads full or unwritable).
  const storageError = Object.assign(new Error("ENOSPC: no space left on device, open '/srv/app/temp_uploads/abc'"), {
    code: 'ENOSPC',
  });
  const storage = invoke(storageError);
  assert.equal(storage.status, undefined);
  assert.equal(storage.body, undefined);
  assert.equal(storage.nextError, storageError);
  // The API error boundary keeps it a sanitized server error.
  assert.deepEqual(describeApiError(storage.nextError), {
    status: 500,
    body: { error: 'Internal server error', code: 'INTERNAL_ERROR' },
  });

  // Plain errors are not treated as validation rejections.
  const plain = new Error('Unexpected end of form');
  assert.equal(invoke(plain).nextError, plain);

  // Multer stream teardown is not a client limit and keeps server classification.
  const destroyed = new multer.MulterError('STREAM_DESTROYED');
  const destroyedResult = invoke(destroyed);
  assert.equal(destroyedResult.status, undefined);
  assert.equal(destroyedResult.nextError, destroyed);
});
