import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { DataQueue } from "./data-queue";

it("admits one parser, in order, even on error and repeated callbacks", () => {
  const q = new DataQueue();
  const order: number[] = [];
  const done = vi.fn();
  const complete: Array<(err?: Error) => void> = [];
  for (const i of [1, 2, 3]) {
    q.submit(
      new PassThrough(),
      (cb) => {
        order.push(i);
        complete.push(cb);
      },
      done,
    );
  }
  expect(order).toEqual([1]);
  complete[0]!(new Error());
  complete[0]!();
  expect(order).toEqual([1, 2]);
  complete[1]!();
  complete[2]!();
  expect(order).toEqual([1, 2, 3]);
  expect(done).toHaveBeenCalledTimes(3);
});
it("defers excess and timed out work without submitting it", () => {
  vi.useFakeTimers();
  try {
    const q = new DataQueue(1, 25);
    const submit = vi.fn(),
      reply = vi.fn();
    let first!: () => void;
    q.submit(
      new PassThrough(),
      (cb) => {
        first = cb;
      },
      vi.fn(),
    );
    q.submit(new PassThrough(), submit, reply);
    q.submit(new PassThrough(), submit, reply);
    expect(reply).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(26);
    first();
    expect(submit).not.toHaveBeenCalled();
    expect(reply.mock.calls.map((c) => c[0].responseCode)).toEqual([451, 451]);
  } finally {
    vi.useRealTimers();
  }
});
it("removes a disconnected waiting client", () => {
  const q = new DataQueue();
  const abandoned = new PassThrough(),
    submit = vi.fn();
  let release!: () => void;
  q.submit(
    new PassThrough(),
    (cb) => {
      release = cb;
    },
    vi.fn(),
  );
  q.submit(abandoned, submit, vi.fn());
  abandoned.emit("close");
  q.submit(new PassThrough(), submit, vi.fn());
  release();
  expect(submit).toHaveBeenCalledTimes(1);
});
