import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CollisionLine } from "../../shared/CollisionLine";
import collisions from "./index";
import { writePresence, type Presence } from "./presence";

type Handler = (event: never, ctx: ExtensionContext) => unknown;

function harness() {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler): void {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;

  collisions(pi);

  const ctx = {
    cwd: "/repo",
    sessionManager: {
      getSessionId: () => "self-session",
      getSessionName: () => "my work",
    },
  } as unknown as ExtensionContext;

  return {
    async emit(event: string, data: unknown): Promise<unknown> {
      let last;
      for (const handler of handlers.get(event) ?? []) {
        last = (await handler(data as never, ctx)) ?? last;
      }
      return last;
    },
  };
}

function otherPresence(files: string[]): Presence {
  return {
    sessionId: "other-session",
    pid: 9999,
    cwd: "/repo",
    branch: null,
    title: "other window",
    heartbeat: Date.now(),
    activeFiles: files,
    updatedAt: Date.now(),
  };
}

function writeEvent(path: string) {
  return {
    toolName: "write",
    input: { path },
  };
}

function writeResult(path: string) {
  return {
    toolName: "write",
    input: { path },
    isError: false,
    content: [{ type: "text", text: "written" }],
  };
}

describe("collisions extension", () => {
  let homeBackup: string | undefined;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pim-collisions-test-"));
    homeBackup = process.env.HOME;
    process.env.HOME = dir;
    CollisionLine.resetForTests();
  });

  afterEach(() => {
    process.env.HOME = homeBackup;
    rmSync(dir, { recursive: true, force: true });
    CollisionLine.resetForTests();
  });

  test("warns in the tool result when another fresh session edits the same file", async () => {
    const h = harness();
    await h.emit("session_start", {});
    await writePresence(otherPresence(["/repo/src/auth.ts"]));

    const result = writeResult("src/auth.ts");
    const ret = (await h.emit("tool_result", result)) as {
      content: { text: string }[];
    };

    expect(ret).toBeDefined();
    const warning = ret.content[ret.content.length - 1]!.text;
    expect(warning).toContain("collision warning");
    expect(warning).toContain("other window");
  });

  test("no warning when the other session touches a different file", async () => {
    const h = harness();
    await h.emit("session_start", {});
    await writePresence(otherPresence(["/repo/src/other.ts"]));

    const result = writeResult("src/auth.ts");
    const ret = await h.emit("tool_result", result);

    expect(ret).toBeUndefined();
  });

  test("no warning for stale sessions — crashed windows do not haunt", async () => {
    const h = harness();
    await h.emit("session_start", {});
    const stale = otherPresence(["/repo/src/auth.ts"]);
    await writePresence({
      ...stale,
      heartbeat: Date.now() - 10 * 60 * 1000,
    });

    const result = writeResult("src/auth.ts");
    const ret = await h.emit("tool_result", result);

    expect(ret).toBeUndefined();
  });

  test("own presence file does not self-warn", async () => {
    const h = harness();
    await h.emit("session_start", {});
    // Simulate the extension publishing its own file via tool_call
    await h.emit("tool_call", writeEvent("src/auth.ts"));

    const result = writeResult("src/auth.ts");
    const ret = await h.emit("tool_result", result);

    expect(ret).toBeUndefined();
  });

  test("read-only tools never trigger warnings", async () => {
    const h = harness();
    await h.emit("session_start", {});
    await writePresence(otherPresence(["/repo/src/auth.ts"]));

    const result = {
      toolName: "read",
      input: { path: "src/auth.ts" },
      isError: false,
      content: [{ type: "text", text: "contents" }],
    };
    const ret = await h.emit("tool_result", result);
    expect(ret).toBeUndefined();
  });

  test("footer overlap count appears when both sides touch the same file", async () => {
    const h = harness();
    await h.emit("session_start", {});
    // We edit the file — own active files record it
    await h.emit("tool_call", writeEvent("src/auth.ts"));
    // The other session lists the same absolute path
    await writePresence(otherPresence(["/repo/src/auth.ts"]));
    await h.emit("agent_end", {});

    expect(CollisionLine.count()).toBe(1);
  });
});
