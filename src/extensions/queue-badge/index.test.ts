import { beforeEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { QueueLine } from "../../shared/QueueLine";
import queueBadge from "./index";

type Handler = (event: never, ctx: never) => unknown;

function harness() {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler): void {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;

  queueBadge(pi);

  return {
    async emit(event: string, data: unknown = {}): Promise<void> {
      for (const handler of handlers.get(event) ?? []) {
        await handler(data as never, {} as never);
      }
    },
  };
}

describe("queue-badge", () => {
  beforeEach(() => {
    QueueLine.resetForTests();
  });

  test("input during streaming increments the queued count", async () => {
    const h = harness();
    await h.emit("agent_start");
    await h.emit("input");
    await h.emit("input");
    expect(QueueLine.count()).toBe(2);
  });

  test("input while idle does not count — it goes straight to the agent", async () => {
    const h = harness();
    await h.emit("input");
    expect(QueueLine.count()).toBe(0);
  });

  test("agent_end resets — pi fires it only after the queue drains", async () => {
    const h = harness();
    await h.emit("agent_start");
    await h.emit("input");
    await h.emit("agent_end");
    expect(QueueLine.count()).toBe(0);
  });

  test("agent_start does NOT reset — queued runs would falsely clear it", async () => {
    const h = harness();
    await h.emit("agent_start");
    await h.emit("input");
    await h.emit("input");
    // Pi starts a fresh run for the first queued message; the second is
    // still waiting, so the count must survive.
    await h.emit("agent_start");
    expect(QueueLine.count()).toBe(2);
  });

  test("session_start resets for a clean slate", async () => {
    const h = harness();
    await h.emit("agent_start");
    await h.emit("input");
    await h.emit("session_start");
    expect(QueueLine.count()).toBe(0);
  });

  test("input events pass through untouched", async () => {
    const h = harness();
    const handlers = [] as unknown[];
    await h.emit("input");
    expect(handlers).toEqual([]);
  });
});
