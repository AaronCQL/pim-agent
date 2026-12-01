import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotesLine } from "../../shared/NotesLine";
import notes from "./index";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function harness(sessionId: string) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, (args: string, ctx: never) => unknown>();
  const notifications: string[] = [];
  const widgets = new Map<string, string[] | undefined>();
  let editorText = "";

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

  notes(pi);

  const ctx = {
    hasUI: true,
    ui: {
      notify: (msg: string) => notifications.push(msg),
      setWidget: (key: string, lines: string[] | undefined) =>
        widgets.set(key, lines),
      setEditorText: (text: string) => {
        editorText = text;
      },
      theme: {
        fg: (_token: string, text: string) => text,
        bold: (text: string) => text,
      },
    },
    sessionManager: {
      getSessionId: () => sessionId,
    },
  } as unknown as ExtensionContext;

  return {
    notifications,
    widgets,
    getEditorText: () => editorText,
    async emit(event: string): Promise<void> {
      for (const handler of handlers.get(event) ?? []) {
        await handler({} as never, ctx);
      }
    },
    async cmd(args: string): Promise<void> {
      await commands.get("note")!(args, ctx as never);
    },
    ctx,
  };
}

describe("notes extension", () => {
  let homeBackup: string | undefined;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pim-notes-test-"));
    homeBackup = process.env.HOME;
    process.env.HOME = dir;
    NotesLine.resetForTests();
  });

  afterEach(() => {
    process.env.HOME = homeBackup;
    rmSync(dir, { recursive: true, force: true });
    NotesLine.resetForTests();
  });

  test("add appends a timestamped note and updates the footer count", async () => {
    const h = harness("sess-1");
    await h.emit("session_start");
    await h.cmd("add nhớ kiểm tra lại migration");
    expect(NotesLine.count()).toBe(1);
    await h.cmd("add xong thì merge PR");
    expect(NotesLine.count()).toBe(2);
  });

  test("notes persist across sessions with the same session id", async () => {
    const h1 = harness("sess-2");
    await h1.emit("session_start");
    await h1.cmd("add persistent note");
    const h2 = harness("sess-2");
    await h2.emit("session_start");
    expect(NotesLine.count()).toBe(1);
  });

  test("notes are isolated per session id", async () => {
    const h1 = harness("sess-3");
    await h1.emit("session_start");
    await h1.cmd("add only in sess-3");
    const h2 = harness("sess-other");
    await h2.emit("session_start");
    expect(NotesLine.count()).toBe(0);
  });

  test("clear empties everything", async () => {
    const h = harness("sess-4");
    await h.emit("session_start");
    await h.cmd("add something");
    await h.cmd("add something else");
    await h.cmd("clear");
    expect(NotesLine.count()).toBe(0);
    expect(h.widgets.get("notes-panel")).toBeUndefined();
  });

  test("bare /note toggles the panel with note contents", async () => {
    const h = harness("sess-5");
    await h.emit("session_start");
    await h.cmd("add visible content");
    h.widgets.delete("notes-panel");
    await h.cmd("");
    const panel = h.widgets.get("notes-panel");
    expect(panel).toBeDefined();
    expect(panel!.some((line) => line.includes("visible content"))).toBe(true);
    await h.cmd("");
    expect(h.widgets.get("notes-panel")).toBeUndefined();
  });

  test("panel auto-shows on session start when notes exist", async () => {
    const h1 = harness("sess-6");
    await h1.emit("session_start");
    await h1.cmd("add returning user sees this");
    const h2 = harness("sess-6");
    await h2.emit("session_start");
    const panel = h2.widgets.get("notes-panel");
    expect(panel).toBeDefined();
    expect(panel!.some((line) => line.includes("returning user"))).toBe(true);
  });

  test("typing input dismisses the panel but keeps the notes", async () => {
    const h = harness("sess-7");
    await h.emit("session_start");
    await h.cmd("add stays put");
    await h.cmd(""); // open panel
    await h.emit("input");
    expect(h.widgets.get("notes-panel")).toBeUndefined();
    expect(NotesLine.count()).toBe(1);
  });

  test("no agent-facing behavior: notes never touch editor text or session messages", async () => {
    const h = harness("sess-8");
    await h.emit("session_start");
    await h.cmd("add internal reminder");
    expect(h.getEditorText()).toBe("");
  });

  test("toggle with no notes explains how to add one", async () => {
    const h = harness("sess-9");
    await h.emit("session_start");
    await h.cmd("");
    expect(h.notifications.some((n) => n.includes("/note add"))).toBe(true);
  });

  test("multiline input becomes one entry per line", async () => {
    const h = harness("sess-10");
    await h.emit("session_start");
    await h.cmd("add line one\nline two\n\nline three");
    expect(NotesLine.count()).toBe(3);
  });

  test("panel shows only the recent tail when notes are many", async () => {
    const h = harness("sess-11");
    await h.emit("session_start");
    for (let i = 1; i <= 8; i++) {
      await h.cmd(`add item ${i}`);
    }
    h.widgets.delete("notes-panel");
    await h.cmd("");
    const panel = h.widgets.get("notes-panel")!;
    const rendered = panel.join("\n");
    expect(rendered).not.toContain("item 1");
    expect(rendered).not.toContain("item 3");
    expect(rendered).toContain("item 8");
    expect(rendered).toContain("earlier");
  });

  test("/note all expands to the full log", async () => {
    const h = harness("sess-12");
    await h.emit("session_start");
    for (let i = 1; i <= 8; i++) {
      await h.cmd(`add entry ${i}`);
    }
    await h.cmd("all");
    const panel = h.widgets.get("notes-panel")!;
    const rendered = panel.join("\n");
    expect(rendered).toContain("entry 1");
    expect(rendered).toContain("entry 8");
  });
});
