import { Readable } from "node:stream";

type Done = (error?: Error) => void;

// Leave waiting DATA streams unread so that TCP applies backpressure.
// Bound both the number of waiting clients and their wait time.
export class DataQueue {
  private busy = false;
  private waiting = new Set<() => void>();

  constructor(
    private capacity = 4,
    private waitMs = 60_000,
  ) {}

  submit(source: Readable, process: (complete: Done) => void, done: Done) {
    const fail = () => {
      source.once("error", () => {});
      source.resume();
      done(
        Object.assign(new Error("4.3.2 Relay busy, try again"), {
          responseCode: 451,
        }),
      );
    };
    const start = () => {
      this.busy = true;
      let called = false;
      const complete: Done = (err) => {
        if (called) return;
        called = true;
        try {
          done(err);
        } finally {
          this.busy = false;
          this.waiting.values().next().value?.();
        }
      };
      try {
        process(complete);
      } catch {
        source.resume();
        complete(
          Object.assign(new Error("4.3.0 Submission failed"), {
            responseCode: 451,
          }),
        );
      }
    };
    if (!this.busy) return start();
    if (this.waiting.size >= this.capacity) return fail();

    const clear = () => {
      clearTimeout(timer);
      source.off("error", cancel);
      source.off("close", cancel);
      return this.waiting.delete(next);
    };
    const cancel = () => {
      if (clear()) fail();
    };
    const next = () => {
      if (clear()) start();
    };
    const timer = setTimeout(cancel, this.waitMs);
    this.waiting.add(next);
    source.once("error", cancel);
    source.once("close", cancel);
  }
}
