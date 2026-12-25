/**
 * Attachment-related HTTP handlers.
 */

import type { Response } from 'express';
import type { FlatRequest as Request } from '../../../requestTypes.js';
import { AttachmentContentValidationError, AttachmentService, parseExistingContextConfig, type TaskDraftConfig } from '@propr/core';
import type { MulterFile } from '@propr/core';
import type { OwnershipResult } from '../types.js';
import { validateUUID } from '../../validation.js';
import { inlineAttachmentDisposition } from '../../attachmentDisposition.js';

interface AttachmentContentDeps {
  verifyOwnership: (draftId: string, userId: string, fields: string[]) => Promise<OwnershipResult>;
}

export function createGetAttachmentContentHandler(deps: AttachmentContentDeps) {
  return async function getAttachmentContent(req: Request, res: Response): Promise<void> {
    // Validate draft ID
    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) {
      res.status(400).json({ error: idValidation.error });
      return;
    }

    // Validate attachment ID
    const attachmentIdValidation = validateUUID(req.params.attachmentId, 'Attachment ID');
    if (!attachmentIdValidation.valid) {
      res.status(400).json({ error: attachmentIdValidation.error });
      return;
    }

    try {
      const ownership = await deps.verifyOwnership(req.params.id, req.user!.id, ['user_id', 'attachments']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      let attachments: { id: string; storedPath: string; mimeType: string; originalName: string }[] = [];
      const rawAttachments = ownership.draft?.attachments;
      if (typeof rawAttachments === 'string') {
        try { attachments = JSON.parse(rawAttachments); } catch { attachments = []; }
      } else if (Array.isArray(rawAttachments)) {
        attachments = rawAttachments;
      }
      const attachment = attachments.find(a => a.id === req.params.attachmentId);
      if (!attachment) { res.status(404).json({ error: 'Attachment not found' }); return; }

      const content = await AttachmentService.getAttachmentContent(attachment.storedPath);
      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Disposition', inlineAttachmentDisposition(attachment.originalName));
      res.send(content);
    } catch (error) {
      console.error('Get attachment content error:', error);
      res.status(500).json({ error: 'Failed to get attachment content' });
    }
  };
}

interface UploadAttachmentDeps {
  verifyOwnership: (draftId: string, userId: string, fields?: string[]) => Promise<OwnershipResult>;
  tempRoot?: string;
}

async function removeUploadedTempFile(filePath: string | undefined, tempRoot?: string): Promise<void> {
  if (!filePath) return;
  try {
    await AttachmentService.removeTemporaryUpload(filePath, tempRoot);
  } catch (error) {
    console.error('Failed to remove temporary upload:', error);
  }
}

export function createUploadAttachmentHandler(deps: UploadAttachmentDeps) {
  return async function uploadAttachment(req: Request, res: Response): Promise<void> {
    if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return; }
    try {
      // Multer has already written the file by this point, so validation and
      // authorization exits must still flow through the cleanup below.
      const idValidation = validateUUID(req.params.id, 'Draft ID');
      if (!idValidation.valid) {
        res.status(400).json({ error: idValidation.error });
        return;
      }

      const ownership = await deps.verifyOwnership(req.params.id, req.user!.id, ['context_config']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const attachment = await AttachmentService.processUpload(req.file as MulterFile, req.params.id, {
        tempRoot: deps.tempRoot,
        draftOwnerId: typeof ownership.draft?.user_id === 'string' ? ownership.draft.user_id : req.user!.id,
        fullTextRequired: true,
        planImport: parseExistingContextConfig(ownership.draft?.context_config as TaskDraftConfig | string | null)?.mode === 'import',
      });
      res.json(attachment);
    } catch (error) {
      if (error instanceof AttachmentContentValidationError) {
        res.status(400).json({ error: error.message });
        return;
      }
      console.error('Upload attachment error:', error);
      res.status(500).json({ error: 'Failed to process attachment' });
    } finally {
      // AttachmentService also cleans its input. This idempotent boundary cleanup
      // covers requests rejected before the service is called and unexpected
      // service failures without trusting every downstream path to remember it.
      await removeUploadedTempFile(req.file.path, deps.tempRoot);
    }
  };
}

interface DeleteAttachmentDeps {
  verifyOwnership: (draftId: string, userId: string, fields?: string[]) => Promise<OwnershipResult>;
}

export function createDeleteAttachmentHandler(deps: DeleteAttachmentDeps) {
  return async function deleteAttachment(req: Request, res: Response): Promise<void> {
    // Validate draft ID
    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) {
      res.status(400).json({ error: idValidation.error });
      return;
    }

    // Validate attachment ID
    const attachmentIdValidation = validateUUID(req.params.attachmentId, 'Attachment ID');
    if (!attachmentIdValidation.valid) {
      res.status(400).json({ error: attachmentIdValidation.error });
      return;
    }

    try {
      const ownership = await deps.verifyOwnership(req.params.id, req.user!.id);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }

      const ownerId = typeof ownership.draft?.user_id === 'string' ? ownership.draft.user_id : req.user!.id;
      await AttachmentService.deleteAttachment(req.params.id, req.params.attachmentId, ownerId);
      res.status(204).send();
    } catch (error) {
      console.error('Delete attachment error:', error);
      const message = error instanceof Error ? error.message : 'Failed to delete attachment';
      res.status(message.includes('not found') ? 404 : 500).json({ error: message });
    }
  };
}
