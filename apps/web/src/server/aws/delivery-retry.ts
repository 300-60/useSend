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
