import sharp from 'sharp';
import fs from 'fs-extra';
import { UnreadableAttachmentImageError } from './attachmentContentValidation.js';

const MAX_IMAGE_INPUT_PIXELS = 4096 * 4096;
type ImageStep = { dimension: number; quality: number };
export type ImageOptimizationInput = string | Buffer | { uploadedImage: Buffer };

function imagePipeline(input: string | Buffer, step: ImageStep) {
  return sharp(input, { limitInputPixels: MAX_IMAGE_INPUT_PIXELS })
    .resize({ width: step.dimension, height: step.dimension, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: step.quality });
}

/** Sharp exposes plain errors, not typed input failures. Recognize only its
 * specific input/limit errors and known decode errors from the image loaders.
 * Unknown encoder, resource and native failures must remain server errors. */
function isUnreadableInput(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return /^(?:Input Buffer is empty$|Input buffer contains unsupported image format$|Input buffer has corrupt header:|Input image exceeds (?:pixel|channel) limit$)/i.test(message)
    || /^(?:VipsJpeg: (?:premature end of (?:JPEG image|input file)|Corrupt JPEG data:)|pngload_buffer: libspng read error|webp2vips: unable to read pixels|gifload_buffer: (?:no frames in GIF|bad frame))/i.test(message);
}

export async function writeOptimizedImage(input: ImageOptimizationInput, finalPath: string, step: ImageStep): Promise<void> {
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    // Existing stored/remote image processing retains its file-output behavior.
    await imagePipeline(input, step).toFile(finalPath);
    return;
  }
  let output: Buffer;
  try {
    // Only the uploaded bytes enter this bounded image transformation, not a
    // filesystem path. A read, write, stat or persistence failure cannot be
    // confused with a decoder rejection.
    output = await imagePipeline(input.uploadedImage, step).toBuffer();
  } catch (error) {
    if (isUnreadableInput(error)) throw new UnreadableAttachmentImageError(error);
    throw error;
  }
  await fs.writeFile(finalPath, output);
}
