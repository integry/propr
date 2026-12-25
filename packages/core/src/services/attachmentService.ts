import fs from 'fs-extra';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../db/connection.js';
import { replayableTransaction } from '../db/sqliteRetry.js';
import type { Logger } from 'pino';
import { decodeUploadedText } from './attachmentText.js';
import { fetchRemoteImage } from './remoteImageFetch.js';
import { AttachmentContentValidationError } from './attachmentContentValidation.js';
import { writeOptimizedImage, type ImageOptimizationInput } from './attachmentImage.js';

type ImageOptimizationLogger = {
  debug?: (obj: unknown, msg?: string) => void;
  info?: (obj: unknown, msg?: string) => void;
  warn?: (obj: unknown, msg?: string) => void;
};

const STORAGE_ROOT = path.join(process.cwd(), 'storage', 'drafts');
const TEMP_UPLOAD_ROOT = path.join(process.cwd(), 'temp_uploads');
const UUID_PATH_SEGMENT_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE_DIMENSION = 1024;
const IMAGE_QUALITY = 80; // WebP quality (0-100)
const DEFAULT_MAX_OPTIMIZED_IMAGE_BYTES = 512 * 1024;
const IMAGE_OPTIMIZATION_STEPS = [
  { dimension: MAX_IMAGE_DIMENSION, quality: IMAGE_QUALITY },
  { dimension: 768, quality: 75 },
  { dimension: 640, quality: 70 },
  { dimension: 512, quality: 65 },
  { dimension: 384, quality: 60 },
  { dimension: 320, quality: 55 }
];

/**
 * Calculate token estimate for an image based on file size.
 * Images are embedded as base64 text, so we calculate:
 * - Base64 encoding increases size by ~33% (4/3 ratio)
 * - Text tokenization: ~4 characters per token
 * - Add 10% buffer for XML wrapper overhead
 */
function calculateImageTokenEstimate(fileSizeBytes: number): number {
  const base64Size = Math.ceil(fileSizeBytes * 4 / 3);
  const tokenEstimate = Math.ceil(base64Size / 4);
  return Math.ceil(tokenEstimate * 1.1); // 10% buffer for XML overhead
}

function getMaxOptimizedImageBytes(maxBytes?: number): number {
  if (maxBytes && Number.isFinite(maxBytes) && maxBytes > 0) {
    return Math.floor(maxBytes);
  }
  const configured = Number.parseInt(
    process.env.ATTACHMENT_MAX_OPTIMIZED_IMAGE_BYTES || String(DEFAULT_MAX_OPTIMIZED_IMAGE_BYTES),
    10
  );
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_OPTIMIZED_IMAGE_BYTES;
}

async function optimizeImageForContext(
  input: ImageOptimizationInput,
  finalPath: string,
  logger?: ImageOptimizationLogger,
  maxBytesOverride?: number
): Promise<{ size: number; dimension: number; quality: number; withinLimit: boolean }> {
  const maxBytes = getMaxOptimizedImageBytes(maxBytesOverride);
  let lastResult: { size: number; dimension: number; quality: number; withinLimit: boolean } | null = null;

  for (const step of IMAGE_OPTIMIZATION_STEPS) {
    await writeOptimizedImage(input, finalPath, step);

    const stats = await fs.stat(finalPath);
    lastResult = {
      size: stats.size,
      dimension: step.dimension,
      quality: step.quality,
      withinLimit: stats.size <= maxBytes
    };

    if (lastResult.withinLimit) {
      logger?.debug?.({ ...lastResult, maxBytes }, 'Optimized image attachment within size limit');
      return lastResult;
    }
  }

  logger?.warn?.({ ...lastResult, maxBytes }, 'Optimized image attachment still exceeds size limit at lowest quality');
  return lastResult!;
}

export async function ensureImageFitsContext(
  imagePath: string,
  logger?: ImageOptimizationLogger,
  maxBytes?: number
): Promise<{ size: number; optimized: boolean }> {
  const effectiveMaxBytes = getMaxOptimizedImageBytes(maxBytes);
  const stats = await fs.stat(imagePath);
  if (stats.size <= effectiveMaxBytes) {
    return { size: stats.size, optimized: false };
  }

  const tempPath = `${imagePath}.optimized-${uuidv4()}.webp`;
  const optimization = await optimizeImageForContext(imagePath, tempPath, logger, effectiveMaxBytes);
  await fs.move(tempPath, imagePath, { overwrite: true });
  logger?.info?.({
    path: imagePath,
    originalSize: stats.size,
    optimizedSize: optimization.size,
    dimension: optimization.dimension,
    quality: optimization.quality
  }, 'Downsized stored image attachment to fit context');

  return { size: optimization.size, optimized: true };
}

export async function loadImageBufferForContext(
  imagePath: string,
  logger?: ImageOptimizationLogger,
  maxBytes?: number
): Promise<{ buffer: Buffer; optimized: boolean; size: number }> {
  const effectiveMaxBytes = getMaxOptimizedImageBytes(maxBytes);
  const stats = await fs.stat(imagePath);
  if (stats.size <= effectiveMaxBytes) {
    return { buffer: await fs.readFile(imagePath), optimized: false, size: stats.size };
  }

  const tempPath = `${imagePath}.context-${uuidv4()}.webp`;
  try {
    const optimization = await optimizeImageForContext(imagePath, tempPath, logger, effectiveMaxBytes);
    const buffer = await fs.readFile(tempPath);
    logger?.info?.({
      path: imagePath,
      originalSize: stats.size,
      optimizedSize: optimization.size,
      dimension: optimization.dimension,
      quality: optimization.quality
    }, 'Created downsized image attachment for context');
    return { buffer, optimized: true, size: optimization.size };
  } finally {
    await fs.remove(tempPath).catch(() => undefined);
  }
}

const ALLOWED_TEXT_MIMETYPES = [
  'text/plain',
  'text/html',
  'text/css',
  'text/javascript',
  'text/markdown',
  'text/xml',
  'text/csv',
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript'
];

const ALLOWED_CODE_EXTENSIONS = [
  '.js', '.ts', '.jsx', '.tsx', '.py', '.rb', '.go', '.rs', '.java',
  '.c', '.cpp', '.h', '.hpp', '.cs', '.php', '.swift', '.kt', '.scala',
  '.sh', '.bash', '.zsh', '.yaml', '.yml', '.toml', '.json', '.xml',
  '.html', '.css', '.scss', '.sass', '.less', '.md', '.txt', '.log',
  '.sql', '.graphql', '.vue', '.svelte'
];

const BINARY_MIMETYPES = [
  'application/octet-stream',
  'application/zip',
  'application/x-rar-compressed',
  'application/x-tar',
  'application/gzip',
  'application/x-7z-compressed',
  'application/x-executable',
  'application/x-sharedlib',
  'application/x-mach-binary',
  'application/vnd.microsoft.portable-executable'
];

export interface Attachment {
  id: string;
  originalName: string;
  storedPath: string;
  mimeType: string;
  size: number;
  tokenEstimate: number;
  type: 'image' | 'text';
}

export interface MulterFile {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  destination: string;
  filename: string;
  path: string;
  buffer?: Buffer;
}

export interface ProcessUploadOptions {
  planImport?: boolean;
  /** Reject rather than silently truncating requirements for normal plan generation. */
  fullTextRequired?: boolean;
  storageRoot?: string;
  tempRoot?: string;
  /** Owner of the draft verified by the planner handler. */
  draftOwnerId?: string;
  persistAttachment?: (draftId: string, attachment: Attachment) => Promise<void>;
}

function validateDraftPathSegment(draftId: string): string {
  const safeDraftId = path.basename(draftId);
  if (safeDraftId !== draftId || !UUID_PATH_SEGMENT_PATTERN.test(safeDraftId)) {
    throw new Error('Draft ID must be a valid UUID');
  }
  return safeDraftId;
}

function validateOriginalFilename(originalName: string): string {
  const safeOriginalName = path.basename(originalName);
  if (
    !safeOriginalName
    || safeOriginalName === '.'
    || safeOriginalName === '..'
    || safeOriginalName !== originalName
  ) {
    throw new Error('Invalid attachment filename');
  }
  return safeOriginalName;
}

function resolveTemporaryUploadPath(filePath: string, tempRoot: string = TEMP_UPLOAD_ROOT): string {
  const resolvedRoot = path.resolve(tempRoot);
  const safeFilename = path.basename(filePath);
  const safePath = path.join(resolvedRoot, safeFilename);
  if (
    !safeFilename
    || safeFilename === '.'
    || safeFilename === '..'
    || path.dirname(safePath) !== resolvedRoot
    || path.resolve(filePath) !== safePath
  ) {
    throw new Error('Temporary upload path is outside the configured upload directory');
  }
  return safePath;
}

function isImageType(mimetype: string, ext: string): boolean {
  return mimetype.startsWith('image/') ||
    ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tiff'].includes(ext);
}

function isTextType(mimetype: string, ext: string): boolean {
  return ALLOWED_TEXT_MIMETYPES.some(t => mimetype.startsWith(t.split('/')[0] + '/')) ||
    mimetype.startsWith('text/') ||
    ALLOWED_CODE_EXTENSIONS.includes(ext);
}

function isBinaryType(mimetype: string, ext: string): boolean {
  if (BINARY_MIMETYPES.includes(mimetype)) {
    return true;
  }
  const binaryExtensions = ['.exe', '.dll', '.so', '.dylib', '.bin', '.zip', '.tar', '.gz', '.rar', '.7z'];
  return binaryExtensions.includes(ext);
}

function parseDraftAttachments(raw: unknown): Attachment[] {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return []; }
  }
  return Array.isArray(raw) ? raw : [];
}

/**
 * Serialize the list read and write in SQLite's immediate transaction. The
 * callback does only SQL/pure list work, so the retry layer may replay it.
 * Files must not be changed before the metadata commit is known to succeed.
 */
async function changeDraftAttachments<T>(
    draftId: string,
    ownerId: string | undefined,
    change: (current: Attachment[]) => { attachments: Attachment[]; result: T },
): Promise<T> {
  return db.transaction(async (trx): Promise<T> => {
    const draftQuery = trx('task_drafts').where({ draft_id: draftId });
    if (ownerId !== undefined) draftQuery.andWhere({ user_id: ownerId });
    const draft = await draftQuery.clone().first('attachments');
    if (!draft) throw new Error('Draft not found');
    const changed = change(parseDraftAttachments(draft.attachments));
    const updated = await draftQuery.update({
      attachments: JSON.stringify(changed.attachments),
      updated_at: trx.fn.now(),
    });
    if (updated !== 1) throw new Error('Draft not found');
    return changed.result;
  }, replayableTransaction());
}

async function persistAttachment(draftId: string, attachment: Attachment, ownerId?: string): Promise<void> {
  await changeDraftAttachments(draftId, ownerId, current => ({
    attachments: [...current, attachment],
    result: undefined,
  }));
}

export class AttachmentService {
  static async removeTemporaryUpload(filePath: string, tempRoot?: string): Promise<void> {
    await fs.remove(resolveTemporaryUploadPath(filePath, tempRoot));
  }

  static async processUpload(
    file: MulterFile,
    draftId: string,
    options: ProcessUploadOptions = {},
  ): Promise<Attachment> {
    const tempPath = resolveTemporaryUploadPath(file.path, options.tempRoot);
    let finalPath: string | undefined;

    try {
      const safeDraftId = validateDraftPathSegment(draftId);
      const originalName = validateOriginalFilename(file.originalname);
      const draftDir = path.join(options.storageRoot ?? STORAGE_ROOT, safeDraftId);
      const fileId = uuidv4();
      const ext = path.extname(originalName).toLowerCase();
      if (isBinaryType(file.mimetype, ext)) {
        throw new AttachmentContentValidationError('Binary files are not supported. Please upload images or text files only.');
      }

      const isImage = isImageType(file.mimetype, ext);
      const isText = isTextType(file.mimetype, ext);
      if (options.planImport && (isImage || !isText || ext === '.pdf')) {
        throw new AttachmentContentValidationError('Unsupported file type. Upload a text file to import a plan.');
      }
      if (!isImage && !isText) {
        throw new AttachmentContentValidationError(`Unsupported file type: ${file.mimetype}. Please upload images or text files.`);
      }

      await fs.ensureDir(draftDir);
      const candidatePath = path.join(draftDir, `${fileId}${isImage ? '.webp' : ext || '.txt'}`);
      // Reserve the generated path exclusively. If it already exists, neither
      // processing nor rollback is authorized to overwrite/remove that file.
      const fd = await fs.open(candidatePath, 'wx');
      finalPath = candidatePath;
      await fs.close(fd);
      let tokenEstimate = 0;
      let fileSize = 0;

      if (isImage) {
        const optimization = await optimizeImageForContext({ uploadedImage: await fs.readFile(tempPath) }, finalPath);
        fileSize = optimization.size;
        tokenEstimate = calculateImageTokenEstimate(fileSize);
      } else {
        const content = decodeUploadedText(await fs.readFile(tempPath), options);
        await fs.writeFile(finalPath, content, 'utf-8');
        const stats = await fs.stat(finalPath);
        fileSize = stats.size;
        tokenEstimate = Math.ceil(content.length / 4);
      }

      // Do not publish metadata while Multer's plaintext temporary copy remains.
      await fs.remove(tempPath);

      const attachment: Attachment = {
        id: fileId,
        originalName,
        storedPath: path.relative(process.cwd(), finalPath),
        mimeType: isImage ? 'image/webp' : 'text/plain',
        size: fileSize,
        tokenEstimate,
        type: isImage ? 'image' : 'text'
      };
      if (options.persistAttachment) await options.persistAttachment(safeDraftId, attachment);
      else await persistAttachment(safeDraftId, attachment, options.draftOwnerId);
      return attachment;
    } catch (error) {
      if (finalPath) await fs.remove(finalPath).catch(() => undefined);
      throw error;
    } finally {
      await fs.remove(tempPath).catch(() => undefined);
    }
  }

  static async deleteAttachment(draftId: string, attachmentId: string, ownerId?: string): Promise<void> {
    if (!db) throw new Error('Database not available');

    const detached = await changeDraftAttachments(draftId, ownerId, current => {
      const attachment = current.find(a => a.id === attachmentId);
      if (!attachment) throw new Error('Attachment not found');
      const attachments = current.filter(a => a.id !== attachmentId);
      return {
        attachments,
        // A legacy duplicate path that is still listed must remain readable.
        result: attachments.some(a => a.storedPath === attachment.storedPath) ? undefined : attachment,
      };
    });

    // A failed/rolled-back DB write leaves the file intact. Once committed, a
    // concurrent upload cannot restore the removed entry, and unlink failure
    // can at worst leave an unlisted file (never a broken visible attachment).
    if (detached) await fs.remove(path.join(process.cwd(), detached.storedPath));
  }

  static async getAttachmentContent(storedPath: string): Promise<Buffer> {
    const filePath = path.join(process.cwd(), storedPath);
    return fs.readFile(filePath);
  }

  /**
   * Downloads a remote image from a URL and saves it to the target directory.
   * The image is optimized (resized and compressed) before saving.
   *
   * @param url - The URL of the image to download
   * @param targetDir - The directory to save the image to
   * @param logger - Optional logger for debugging/warnings
   * @param authToken - Optional authentication token for GitHub URLs
   * @returns The absolute path to the saved file
   */
  static async downloadRemoteImage(url: string, targetDir: string, logger?: Logger, authToken?: string): Promise<string> {
    await fs.ensureDir(targetDir);

    // Generate a unique filename with UUID
    const fileId = uuidv4();
    const finalFilename = `${fileId}.webp`;
    const finalPath = path.join(targetDir, finalFilename);

    try {
      const buffer = await fetchRemoteImage(url, { authToken, logger });
      const optimization = await optimizeImageForContext(buffer, finalPath, logger);

      logger?.debug?.({ savedTo: finalPath, imageSize: optimization.size }, 'Successfully downloaded and optimized remote image');

      return finalPath;
    } catch (error) {
      await fs.remove(finalPath).catch(() => undefined);
      logger?.warn?.({ error: (error as Error).message }, 'Failed to download remote image');
      throw error;
    }
  }
}
