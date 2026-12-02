import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HEARTBEAT_FRESH_MS,
  isFresh,
  readAllPresence,
  removePresence,
  writePresence,
  type Presence,
} from "./presence";

function presence(overrides: Partial<Presence> = {}): Presence {
  return {
    sessionId: "sess-a",
    pid: 1234,
    cwd: "/repo",
    branch: null,
    title: "fix login",
    heartbeat: Date.now(),
    activeFiles: ["/repo/src/auth.ts"],
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("presence files", () => {
  let homeBackup: string | undefined;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pim-presence-test-"));
    homeBackup = process.env.HOME;
    process.env.HOME = dir;
  });

  afterEach(() => {
    process.env.HOME = homeBackup;
    rmSync(dir, { recursive: true, force: true });
  });

  test("write then read round-trips a presence", async () => {
    await writePresence(presence());
    const all = await readAllPresence();
    expect(all.length).toBe(1);
    expect(all[0]!.sessionId).toBe("sess-a");
    expect(all[0]!.activeFiles).toEqual(["/repo/src/auth.ts"]);
  });

  test("multiple sessions coexist", async () => {
    await writePresence(presence());
    await writePresence(presence({ sessionId: "sess-b" }));
    const all = await readAllPresence();
    expect(all.length).toBe(2);
  });

  test("malformed files are skipped, not fatal", async () => {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const pdir = join(dir, ".pi", "presence");
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, "broken.json"), "{not json");
    writeFileSync(join(pdir, "wrong.json"), JSON.stringify({ nope: 1 }));
    await writePresence(presence());
    const all = await readAllPresence();
    expect(all.length).toBe(1);
  });

  test("remove deletes the file and missing files are fine", async () => {
    await writePresence(presence());
    await removePresence("sess-a");
    expect(await readAllPresence()).toEqual([]);
    await removePresence("sess-a"); // no throw
  });

  test("isFresh honors the heartbeat window", () => {
    const now = Date.now();
    expect(isFresh(presence({ heartbeat: now }), now)).toBe(true);
    expect(
      isFresh(presence({ heartbeat: now - HEARTBEAT_FRESH_MS - 1 }), now)
    ).toBe(false);
  });
});
