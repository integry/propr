/** An intentional rejection of uploaded content, safe to show to the client. */
export class AttachmentContentValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AttachmentContentValidationError';
  }
}

export class UnreadableAttachmentImageError extends AttachmentContentValidationError {
  constructor(cause: unknown) {
    super('The uploaded image could not be read or exceeds the supported image limits. Please reattach a valid image.', { cause });
    this.name = 'UnreadableAttachmentImageError';
  }
}
