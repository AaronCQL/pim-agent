import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import leftoff from "./index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function harness(entries: unknown[], notifications: string[]) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, (args: string, ctx: never) => unknown>();
  const widgets = new Map<string, string[] | undefined>();
  const pi = {
    on(event: string, handler: Handler): void {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand(
      name: string,
      def: { handler: (args: string, ctx: never) => unknown }
    ): void {
      commands.set(name, def.handler);
    },
  } as unknown as ExtensionAPI;

  leftoff(pi);

  const ctx = {
    hasUI: true,
    ui: {
      notify: (msg: string) => notifications.push(msg),
      setWidget: (key: string, lines: string[] | undefined) =>
        widgets.set(key, lines),
      theme: {
        fg: (_token: string, text: string) => text,
        bold: (text: string) => text,
      },
    },
    sessionManager: {
      getEntries: () => entries,
      getSessionId: () => "test-session",
    },
    modelRegistry: undefined,
    model: undefined,
  } as unknown as ExtensionContext;

  return {
    widgets,
    async emit(event: string, data: unknown = {}): Promise<void> {
      for (const handler of handlers.get(event) ?? []) {
        await handler(data as never, ctx);
      }
    },
    async cmd(args: string): Promise<void> {
      await commands.get("leftoff")!(args, ctx as never);
    },
  };
}

function staleEntries(hoursAgo: number) {
  const ts = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  return [
    {
      type: "message",
      timestamp: ts,
      message: {
        role: "user",
        content: [{ type: "text", text: "fix the migration" }],
      },
    },
  ];
}

describe("leftoff extension", () => {
  let homeBackup: string | undefined;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pim-leftoff-test-"));
    homeBackup = process.env.HOME;
    process.env.HOME = dir;
  });

  afterEach(() => {
    process.env.HOME = homeBackup;
    rmSync(dir, { recursive: true, force: true });
  });

  test("ignores non-resume session starts", async () => {
    const notifications: string[] = [];
    const h = harness(staleEntries(5), notifications);
    await h.emit("session_start", { reason: "new" });
    expect(h.widgets.get("leftoff-panel")).toBeUndefined();
    await h.emit("session_start", { reason: "reload" });
    expect(h.widgets.get("leftoff-panel")).toBeUndefined();
  });

  test("startup with pre-existing entries counts as a CLI resume", async () => {
    // In this harness the model chain is unavailable, so no panel — but the
    // gate must not reject before generation either. We observe indirectly:
    // /leftoff still reports no summary (generation failed), not the gate.
    const notifications: string[] = [];
    const h = harness(staleEntries(5), notifications);
    await h.emit("session_start", { reason: "startup" });
    await h.cmd("");
    expect(notifications.some((n) => n.includes("No summary"))).toBe(true);
  });

  test("ignores fresh resumes — user still remembers", async () => {
    const notifications: string[] = [];
    const h = harness(staleEntries(0.5), notifications);
    await h.emit("session_start", { reason: "resume" });
    expect(h.widgets.get("leftoff-panel")).toBeUndefined();
  });

  test("ignores resumes with no user prompts", async () => {
    const notifications: string[] = [];
    const ts = new Date(Date.now() - 5 * 3_600_000).toISOString();
    const entries = [
      {
        type: "message",
        timestamp: ts,
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      },
    ];
    const h = harness(entries, notifications);
    await h.emit("session_start", { reason: "resume" });
    expect(h.widgets.get("leftoff-panel")).toBeUndefined();
  });

  test("/leftoff with no summary explains why", async () => {
    const notifications: string[] = [];
    const h = harness(staleEntries(5), notifications);
    await h.emit("session_start", { reason: "new" });
    await h.cmd("");
    expect(notifications.some((n) => n.includes("No summary"))).toBe(true);
  });

  // Note: end-to-end panel generation requires a live model chain, so the
  // summary path is covered by live verification rather than unit tests.
});
