import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blastRadiusHints } from "./index";

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  }
}

describe("blastRadiusHints", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pim-blast-test-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    git(dir, ["init", "-b", "main"]);
    writeFileSync(
      join(dir, "src", "mod.ts"),
      "export function oldHelper() { return 1; }\nexport function kept() { return 2; }\n"
    );
    writeFileSync(
      join(dir, "src", "user.ts"),
      'import { oldHelper } from "./mod";\nconsole.log(oldHelper());\n'
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "init"]);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("reports removed exports with their remaining callers", async () => {
    writeFileSync(
      join(dir, "src", "mod.ts"),
      "export function kept() { return 2; }\n"
    );
    const hints = await blastRadiusHints(dir, ["src/mod.ts"]);
    expect(hints.length).toBe(1);
    expect(hints[0]).toContain("oldHelper");
    expect(hints[0]).toContain("user.ts");
  });

  test("no hints when exports are unchanged", async () => {
    writeFileSync(
      join(dir, "src", "mod.ts"),
      "export function oldHelper() { return 1; }\nexport function kept() { return 3; }\n"
    );
    const hints = await blastRadiusHints(dir, ["src/mod.ts"]);
    expect(hints).toEqual([]);
  });

  test("reports when no callers remain", async () => {
    writeFileSync(join(dir, "src", "user.ts"), "// no imports anymore\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "drop usage"]);
    writeFileSync(
      join(dir, "src", "mod.ts"),
      "export function kept() { return 2; }\n"
    );
    const hints = await blastRadiusHints(dir, ["src/mod.ts"]);
    expect(hints.length).toBe(1);
    expect(hints[0]).toContain("(none found)");
  });

  test("reports file deletion", async () => {
    rmSync(join(dir, "src", "mod.ts"));
    const hints = await blastRadiusHints(dir, ["src/mod.ts"]);
    expect(hints.length).toBe(1);
    expect(hints[0]).toContain("deleted");
  });

  test("silently skips files without git history", async () => {
    writeFileSync(join(dir, "src", "new.ts"), "export function x() {}\n");
    const hints = await blastRadiusHints(dir, ["src/new.ts"]);
    expect(hints).toEqual([]);
  });
});
