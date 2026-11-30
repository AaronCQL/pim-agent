import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import herdrCompactionState, { stateAfterCompaction } from "./index";

describe("stateAfterCompaction", () => {
  test("stays working when the compacted turn will be retried", () => {
    expect(
      stateAfterCompaction({ kind: "finished", willRetry: true }, true)
    ).toBe("working");
  });

  test("is idle when compaction finished, no retry, and the agent is idle", () => {
    expect(
      stateAfterCompaction({ kind: "finished", willRetry: false }, true)
    ).toBe("idle");
  });

  test("is working when the agent is still busy after compaction", () => {
    expect(
      stateAfterCompaction({ kind: "finished", willRetry: false }, false)
    ).toBe("working");
    expect(stateAfterCompaction({ kind: "failed" }, false)).toBe("working");
  });

  test("is idle after a failed compaction when the agent is idle", () => {
    expect(stateAfterCompaction({ kind: "failed" }, true)).toBe("idle");
  });
});

type Harness = {
  emit: (event: string, data?: Record<string, unknown>) => Promise<void>;
  received: () => Record<string, unknown>[];
  server: net.Server;
};

function createHarness(
  socketPath: string,
  env: Record<string, string | undefined>
): Harness {
  const handlers = new Map<string, ((event: any, ctx: any) => unknown)[]>();
  const pi = {
    on: (event: string, handler: (e: any, ctx: any) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;

  const savedEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    savedEnv[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  herdrCompactionState(pi);

  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  const received: Record<string, unknown>[] = [];
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      for (const line of chunk.toString().split("\n")) {
        if (!line.trim()) {
          continue;
        }
        try {
          received.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // Ignore partial frames.
        }
      }
      socket.write('{"result":true}\n');
    });
  });

  const ctx = {
    mode: "tui",
    isIdle: () => harness.idle,
    hasUI: true,
  } as unknown as ExtensionContext;

  const harness: Harness & { idle: boolean } = {
    idle: true,
    server,
    emit: async (event, data = {}) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler({ type: event, ...data }, ctx);
      }
      // Socket delivery is async; give it a tick.
      await new Promise((resolve) => setTimeout(resolve, 60));
    },
    received: () => received,
  };

  void server;
  return harness;
}

describe("herdr-compaction extension", () => {
  let dir: string;
  let socketPath: string;
  let harness: Harness & { idle: boolean };
  let listening: Promise<void>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "pim-herdr-test-"));
    socketPath = join(dir, "herdr.sock");
    harness = createHarness(socketPath, {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "wM:test",
      HERDR_SOCKET_PATH: socketPath,
    }) as Harness & { idle: boolean };
    listening = new Promise((resolve) =>
      harness.server.listen(socketPath, resolve)
    );
    await listening;
  });

  afterEach(async () => {
    harness.server.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    rmSync(dir, { recursive: true, force: true });
  });

  test("reports working when compaction starts", async () => {
    await harness.emit("session_before_compact", { reason: "threshold" });
    const states = harness
      .received()
      .map((r) => (r.params as { state?: string })?.state);
    expect(states).toContain("working");
  });

  test("reports working after compaction that will retry", async () => {
    harness.idle = true;
    await harness.emit("session_before_compact", { reason: "overflow" });
    harness.received().length = 0;
    await harness.emit("session_compact", { willRetry: true });
    const states = harness
      .received()
      .map((r) => (r.params as { state?: string })?.state);
    expect(states).toEqual(["working"]);
  });

  test("reports idle after finished compaction when agent is idle", async () => {
    harness.idle = true;
    await harness.emit("session_before_compact", { reason: "threshold" });
    harness.received().length = 0;
    await harness.emit("session_compact", { willRetry: false });
    const states = harness
      .received()
      .map((r) => (r.params as { state?: string })?.state);
    expect(states).toEqual(["idle"]);
  });

  test("compaction failure while agent busy reports working", async () => {
    harness.idle = false;
    await harness.emit("session_before_compact", { reason: "threshold" });
    harness.received().length = 0;
    await harness.emit("session_compact_failed", {});
    const states = harness
      .received()
      .map((r) => (r.params as { state?: string })?.state);
    expect(states).toEqual(["working"]);
  });

  test("settle without a preceding start emits nothing", async () => {
    await harness.emit("session_compact", { willRetry: false });
    expect(harness.received()).toHaveLength(0);
  });

  test("messages carry the pane id and hd-agent source", async () => {
    await harness.emit("session_before_compact", { reason: "manual" });
    const first = harness.received()[0]!;
    expect(first.method).toBe("pane.report_agent");
    const params = first.params as Record<string, unknown>;
    expect(params.pane_id).toBe("wM:test");
    expect(params.source).toBe("hd-agent:compaction");
  });
});

describe("herdr-compaction without herdr env", () => {
  test("registers no handlers when HERDR_ENV is not set", () => {
    const handlers = new Map<string, unknown>();
    const pi = {
      on: (event: string, handler: unknown) => {
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI;

    const saved = {
      HERDR_ENV: process.env.HERDR_ENV,
      HERDR_SOCKET_PATH: process.env.HERDR_SOCKET_PATH,
      HERDR_PANE_ID: process.env.HERDR_PANE_ID,
    };
    delete process.env.HERDR_ENV;
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.HERDR_PANE_ID;
    try {
      herdrCompactionState(pi);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value !== undefined) {
          process.env[key] = value;
        }
      }
    }
    expect(handlers.size).toBe(0);
  });
});
