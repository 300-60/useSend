// SES v2 applies its limit to the complete MIME, including wrapping,
// inline content, text alternatives, filenames and generated headers.
// Do not count the outer SDK transport encoding a second time.
export const SES_MAX_MIME_BYTES = 40_000_000;
export class MessageTooLargeError extends Error {
  constructor() {
    super("Message exceeds the SES v2 limit of 40000000 MIME bytes");
    this.name = "MessageTooLargeError";
  }
}

export async function collectMime(
  stream: AsyncIterable<Uint8Array> | Buffer,
  limit = SES_MAX_MIME_BYTES,
): Promise<Buffer> {
  if (Buffer.isBuffer(stream)) {
    if (stream.byteLength > limit) throw new MessageTooLargeError();
    return stream;
  }
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > limit) throw new MessageTooLargeError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}
