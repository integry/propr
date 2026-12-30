import type { Response } from 'express';
import { DraftPublicationError } from '@propr/core';

export function isValidExpectedRevision(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);
}

export function sendPublicationError(res: Response, error: unknown): boolean {
  if (!(error instanceof DraftPublicationError)) return false;
  res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  return true;
}
