// A dropped response, timeout or multiple SDK attempts leave the outcome uncertain.
export function refusedBeforeSend(value: unknown): boolean {
  const err = value as {
    code?: string;
    syscall?: string;
    $metadata?: { attempts?: number; httpStatusCode?: number };
  };
  return (
    err?.code === "ECONNREFUSED" &&
    err.syscall === "connect" &&
    err.$metadata?.attempts === 1 &&
    err.$metadata.httpStatusCode === undefined
  );
}

// Timeouts, server errors and repeated transport attempts cannot prove rejection.
export function definitiveRejection(value: unknown): boolean {
  const meta = (
    value as { $metadata?: { attempts?: number; httpStatusCode?: number } }
  )?.$metadata;
  const code = meta?.httpStatusCode;
  return (
    (meta?.attempts ?? 1) === 1 &&
    typeof code === "number" &&
    code >= 400 &&
    code < 500 &&
    code !== 408 &&
    code !== 499
  );
}
