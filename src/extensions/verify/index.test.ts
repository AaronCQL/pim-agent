import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { loadConfig } from "./index";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import registerVerify, { NUDGE_THRESHOLD } from "./index";

type Handler = (event: never, ctx: ExtensionContext) => void;

function harness(): {
  handlers: Map<string, Handler[]>;
  commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>;
  notifications: string[];
  ctx: ExtensionContext;
  emit(event: string, data?: unknown): void;
  mutation(count: number): void;
  enableAutoVerify(on?: boolean): Promise<void>;
} {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<
    string,
    (args: string, ctx: ExtensionContext) => Promise<void>
  >();
  const notifications: string[] = [];
  let cwd = "/work";
  const ctx = {
    get cwd() {
      return cwd;
    },
    hasUI: true,
    ui: {
      notify: (message: string) => notifications.push(message),
      setTitle: () => {},
      setWidget: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
  } as unknown as ExtensionContext;

  const pi = {
    on(event: string, handler: Handler): void {
      // pi allows multiple handlers per event within one extension; mirror
      // that in the harness so registration order never drops one.
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(
      name: string,
      options: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      }
    ): void {
      commands.set(name, options.handler);
    },
  } as unknown as ExtensionAPI;

  registerVerify(pi);

  return {
    handlers,
    commands,
    notifications,
    ctx,
    emit(event: string, data?: unknown): void {
      for (const handler of handlers.get(event) ?? []) {
        handler(data as never, ctx);
      }
    },
    mutation(count: number): void {
      for (let i = 0; i < count; i++) {
        for (const handler of handlers.get("tool_result") ?? []) {
          handler({ toolName: "write", isError: false } as never, ctx);
        }
      }
    },
    async enableAutoVerify(on = true): Promise<void> {
      cwd = await mkdtemp(join(tmpdir(), "verify-harness-"));
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "verify.json"),
        JSON.stringify({ autoVerify: on })
      );
      for (const handler of handlers.get("session_start") ?? []) {
        handler({} as never, ctx);
      }
      // session_start loads the config asynchronously; give it a tick.
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

describe("verify nudge", () => {
  test("nudges once enough files were changed when the agent ends", () => {
    const h = harness();
    h.mutation(NUDGE_THRESHOLD);
    h.emit("agent_end", {});
    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]).toContain("/verify-agent-changes");
  });

  test("does not nudge below the threshold", () => {
    const h = harness();
    h.mutation(NUDGE_THRESHOLD - 1);
    h.emit("agent_end", {});
    expect(h.notifications).toHaveLength(0);
  });

  test("failed writes do not count", () => {
    const h = harness();
    for (let i = 0; i < NUDGE_THRESHOLD * 2; i++) {
      for (const handler of h.handlers.get("tool_result") ?? []) {
        handler({ toolName: "write", isError: true } as never, h.ctx);
      }
    }
    h.emit("agent_end", {});
    expect(h.notifications).toHaveLength(0);
  });

  test("read-only tools do not count", () => {
    const h = harness();
    for (let i = 0; i < NUDGE_THRESHOLD * 2; i++) {
      for (const handler of h.handlers.get("tool_result") ?? []) {
        handler({ toolName: "read", isError: false } as never, h.ctx);
      }
    }
    h.emit("agent_end", {});
    expect(h.notifications).toHaveLength(0);
  });

  test("nudges at most once per batch", () => {
    const h = harness();
    h.mutation(NUDGE_THRESHOLD + 3);
    h.emit("agent_end", {});
    h.mutation(2);
    h.emit("agent_end", {});
    expect(h.notifications).toHaveLength(1);
  });

  test("auto-verify does not nudge when enabled — it verifies instead", async () => {
    const h = harness();
    await h.enableAutoVerify();
    h.mutation(NUDGE_THRESHOLD);
    h.emit("agent_end", {});
    // No nudge notification; the verification flow takes over instead.
    expect(
      h.notifications.filter((n) => n.includes("files changed"))
    ).toHaveLength(0);
  });

  test("still nudges when auto-verify is off", async () => {
    const h = harness();
    await h.enableAutoVerify(false);
    h.mutation(NUDGE_THRESHOLD);
    h.emit("agent_end", {});
    expect(
      h.notifications.filter((n) => n.includes("files changed"))
    ).toHaveLength(1);
  });

  test("on/off toggle flips auto-verify without a config file", async () => {
    const h = harness();
    const command = h.commands.get("verify-agent-changes");
    expect(command).toBeDefined();
    await command!("on", h.ctx);
    expect(h.notifications.some((n) => n.includes("auto-verify: on"))).toBe(
      true
    );
    h.mutation(NUDGE_THRESHOLD);
    h.emit("agent_end", {});
    // Auto-verify took over: no nudge text.
    expect(
      h.notifications.filter((n) => n.includes("files changed"))
    ).toHaveLength(0);
  });
});

describe("loadConfig", () => {
  test("defaults to autoVerify off when no config exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "verify-cfg-"));
    try {
      expect((await loadConfig(dir)).autoVerify).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reads autoVerify from .pi/verify.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "verify-cfg-"));
    try {
      await mkdir(join(dir, ".pi"), { recursive: true });
      await writeFile(
        join(dir, ".pi", "verify.json"),
        JSON.stringify({ autoVerify: true })
      );
      expect((await loadConfig(dir)).autoVerify).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("treats malformed config as defaults", async () => {
    const dir = await mkdtemp(join(tmpdir(), "verify-cfg-"));
    try {
      await mkdir(join(dir, ".pi"), { recursive: true });
      await writeFile(join(dir, ".pi", "verify.json"), "not json");
      expect((await loadConfig(dir)).autoVerify).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("collapseReport", () => {
  test("short reports render in full regardless of expansion state", async () => {
    const { collapseReport } = await import("./index");
    const lines = collapseReport("a\nb\nc", false);
    expect(lines).toEqual(["a", "b", "c"]);
  });

  test("long reports collapse to a hint plus the verdict tail", async () => {
    const { collapseReport } = await import("./index");
    const report = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
      "\n"
    );
    const lines = collapseReport(report, false);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe("… 17 earlier lines — /verify-report to expand");
    expect(lines[3]).toBe("line 20");
  });

  test("expanded reports render in full", async () => {
    const { collapseReport } = await import("./index");
    const report = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
      "\n"
    );
    expect(collapseReport(report, true)).toHaveLength(20);
  });
});
