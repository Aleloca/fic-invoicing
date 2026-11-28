/** A body was larger than the allowed size. */
export class BodyTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Body larger than ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

/**
 * Reads a request or response body as UTF-8 text, at most `maxBytes`. A larger declared Content-Length is
 * rejected before reading; otherwise the stream is read until it goes over the limit. In both cases the body
 * is cancelled and `BodyTooLargeError` is thrown.
 */
export async function readTextLimited(message: Request | Response, maxBytes: number): Promise<string> {
  const body = message.body;
  const declared = message.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    await body?.cancel().catch(() => undefined);
    throw new BodyTooLargeError(maxBytes);
  }
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
