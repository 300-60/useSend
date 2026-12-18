import { Readable, Transform } from "node:stream";

// Keep the historical setting on installations that haven't opted in.
// SES v2 documents 40 MB for the complete MIME message.
export function smtpSizeLimit(value?: string) {
  if (value === undefined) return 10 * 1024 * 1024;
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > 40_000_000)
    throw new Error("Invalid USESEND_SMTP_MAX_BYTES (1 to 40000000)");
  return Number(value);
}

// Do not rely on the announced MAIL FROM SIZE. smtp-server can send a
// final 552 *after* onData, by which point a job could already be queued.
// Stop feeding the parser but drain the rest of DATA to the terminator.
export function limitData(source: Readable, limit: number) {
  let total = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      total += chunk.length;
      next(null, total > limit ? undefined : chunk);
    },
  });
  const onError = (error: Error) => stream.destroy(error);
  source.once("error", onError);
  stream.once("close", () => source.off("error", onError));
  source.pipe(stream);
  return { stream, exceeded: () => total > limit };
}
