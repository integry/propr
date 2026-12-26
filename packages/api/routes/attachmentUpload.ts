import multer from 'multer';
import { AttachmentUploadRejectedError, validateAttachmentUpload } from './attachmentUploadFilter.js';

/** Shared parser for planner, goal, task and automation attachments. */
export function createAttachmentUploader(dest: string): multer.Multer {
  // Multer 2.5 forwards this Busboy option, although its current DefinitelyTyped
  // declarations do not yet include it. Browsers send raw UTF-8 filename bytes;
  // decode those at the parser boundary, not by guessing at originalname later.
  // Explicit filename* charsets are still handled by Busboy itself.
  const options: multer.Options & { defParamCharset: 'utf8' } = {
    dest,
    defParamCharset: 'utf8',
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const check = validateAttachmentUpload(file);
      if (!check.valid) return cb(new AttachmentUploadRejectedError(check.error));
      file.mimetype = check.normalizedMimeType;
      cb(null, true);
    },
  };
  return multer(options);
}
