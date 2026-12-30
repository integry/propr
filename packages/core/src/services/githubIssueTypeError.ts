/** Retry an untyped create only after a definite, type-specific rejection. */
export function isUnsupportedIssueTypeError(error: unknown): boolean {
  const details = error as { status?: unknown; message?: string; response?: { data?: { message?: string; errors?: Array<{ field?: string; message?: string }> } } };
  if (details?.status !== 404 && details?.status !== 422) return false;
  const data = details.response?.data;
  const typeMessage = (message: unknown) => typeof message === 'string' &&
    /\b(?:issue\s+)?types?\b.*\b(?:unavailable|unsupported|invalid|not found|not enabled|not allowed|does not exist|not supported|not available)\b|\b(?:unknown|invalid|unsupported)\s+(?:issue\s+)?type\b|\bvalidation failed:\s*type\b/i.test(message);
  return typeMessage(details.message) || typeMessage(data?.message) ||
    (Array.isArray(data?.errors) && data.errors.some(item => item?.field === 'type' || typeMessage(item?.message)));
}
