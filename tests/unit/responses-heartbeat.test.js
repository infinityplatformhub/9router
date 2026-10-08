import { afterEach, describe, expect, it, vi } from "vitest";
import { createDisconnectAwareStream, createStreamController } from "../../open-sse/utils/streamHandler.js";

afterEach(() => vi.useRealTimers());

describe("Responses stream keepalive", () => {
  it("stops keepalive and cancels upstream when the client disconnects", async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    const source = {
      readable: new ReadableStream({ cancel: cancelled }),
      writable: { getWriter: () => ({ abort: () => Promise.resolve() }) },
    };
    const stream = createDisconnectAwareStream(source, createStreamController(), null, 1000);
    const reader = stream.getReader();
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    await reader.cancel("client closed");
    await vi.advanceTimersByTimeAsync(2000);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a silent stream open, preserves terminal bytes, and stops its timer", async () => {
    vi.useFakeTimers();
    let sourceController;
    const source = {
      readable: new ReadableStream({ start(controller) { sourceController = controller; } }),
      writable: { getWriter: () => ({ abort: () => Promise.resolve() }) },
    };
    const stream = createDisconnectAwareStream(source, createStreamController(), null, 1000);
    const reader = stream.getReader();
    let heartbeat;
    const first = reader.read().then(value => { heartbeat = value; return value; });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(heartbeat?.done).toBe(false);
      expect(new TextDecoder().decode(heartbeat.value)).toMatch(/^:.*\n\n$/);
      await first;
      const terminal = new TextEncoder().encode('event: response.completed\ndata: {"type":"response.completed"}\n\n');
      const next = reader.read();
      sourceController.enqueue(terminal);
      expect((await next).value).toEqual(terminal);
      const done = reader.read();
      sourceController.close();
      expect((await done).done).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await reader.cancel();
      await first;
    }
  });
});
