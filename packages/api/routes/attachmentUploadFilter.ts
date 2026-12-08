import type { RequestHandler } from 'express';
import multer from 'multer';
import path from 'path';
import { ALLOWED_EXTENSIONS, ALLOWED_MIME_TYPES } from './validation.js';

const GENERIC_BROWSER_MIME_TYPES = new Set(['', 'application/octet-stream']);

const MIME_TYPE_ALIASES: Readonly<Record<string, string>> = {
  'text/x-markdown': 'text/markdown',
};

/**
 * Browsers (especially on macOS and Windows) frequently send `.md`, `.log`,
 * `.csv`, or `.json` files as `application/octet-stream` or with an empty
 * MIME type. When the extension is an explicitly allowed text format, map
 * those generic browser types to the canonical MIME type.
 */
const EXTENSION_FALLBACK_MIME_TYPES: Readonly<Record<string, string>> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
};

const ALLOWED_MIME_TYPE_SET = new Set<string>(ALLOWED_MIME_TYPES);
const ALLOWED_EXTENSION_SET = new Set<string>(ALLOWED_EXTENSIONS);

/**
 * Resolves a browser-supplied MIME type against `ALLOWED_MIME_TYPES`,
 * stripping MIME parameters (e.g. `; charset=utf-8`), normalizing known
 * aliases (`text/x-markdown` -> `text/markdown`), and falling back by allowed
 * text extension when the browser sends an empty or generic MIME type.
 */
export function resolveAllowedAttachmentMimeType(originalname: string, mimetype: string): string | null {
  const baseMime = (mimetype || '').split(';')[0].trim().toLowerCase();
  const aliased = MIME_TYPE_ALIASES[baseMime] ?? baseMime;

  if (ALLOWED_MIME_TYPE_SET.has(aliased)) {
    return aliased;
  }

  if (GENERIC_BROWSER_MIME_TYPES.has(aliased)) {
    const ext = path.extname(originalname || '').toLowerCase();
    const fallback = EXTENSION_FALLBACK_MIME_TYPES[ext];
    if (fallback && ALLOWED_MIME_TYPE_SET.has(fallback)) {
      return fallback;
    }
  }

  return null;
}

export type AttachmentUploadValidation =
  | { valid: true; normalizedMimeType: string }
  | { valid: false; error: string };

/**
 * Validates filename safety, extension allowlist, and MIME type for uploaded
 * attachments. Returns a user-facing error message suitable for HTTP 400.
 */
export function validateAttachmentUpload(file: { originalname: string; mimetype: string }): AttachmentUploadValidation {
  if (file.originalname.includes('..') || file.originalname.includes('/') || file.originalname.includes('\\')) {
    return { valid: false, error: 'Invalid filename' };
  }
  if (file.originalname.length > 255) {
    return { valid: false, error: 'Filename is too long (max 255 characters)' };
  }

  const ext = path.extname(file.originalname).toLowerCase();
  if (ext && !ALLOWED_EXTENSION_SET.has(ext)) {
    return {
      valid: false,
      error: `Unsupported file type "${ext}". Allowed extensions: ${ALLOWED_EXTENSIONS.join(', ')}`,
    };
  }

  const normalizedMimeType = resolveAllowedAttachmentMimeType(file.originalname, file.mimetype);
  if (!normalizedMimeType) {
    const reported = (file.mimetype || 'unknown').split(';')[0].trim() || 'unknown';
    return {
      valid: false,
      error: `Unsupported file MIME type "${reported}". Allowed extensions: ${ALLOWED_EXTENSIONS.join(', ')} (MIME types: ${ALLOWED_MIME_TYPES.join(', ')})`,
    };
  }

  return { valid: true, normalizedMimeType };
}

function formatUploadMiddlewareError(error: unknown): string {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') return 'File is too large (max 10 MB)';
    if (error.code === 'LIMIT_FILE_COUNT') return 'Too many files uploaded (max 10)';
    return error.message;
  }
  return error instanceof Error && error.message ? error.message : 'Invalid file upload';
}

/**
 * Wraps a Multer middleware so validation and file-limit rejections return a
 * clear HTTP 400 JSON response instead of bubbling into the 500 error handler.
 */
export function wrapAttachmentUploadMiddleware(
  middleware: RequestHandler,
  onError?: (req: Parameters<RequestHandler>[0]) => Promise<void> | void,
): RequestHandler {
  return (req, res, next) => {
    middleware(req, res, (error: unknown) => {
      if (!error) {
        next();
        return;
      }
      const message = formatUploadMiddlewareError(error);
      Promise.resolve(onError?.(req))
        .catch(() => undefined)
        .finally(() => {
          res.status(400).json({ error: message });
        });
    });
  };
}
