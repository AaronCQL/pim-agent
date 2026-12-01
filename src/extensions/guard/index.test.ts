import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import guardExtension from "./index";

type ToolCallVerdict = { block: boolean; reason: string } | undefined;

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@test",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@test",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-b", "main"]);
  writeFileSync(join(cwd, "file.txt"), "init");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-m", "init"]);
}

type Harness = {
  start: () => Promise<void>;
  call: (command: string) => Promise<ToolCallVerdict>;
  result: (command: string, isError?: boolean) => Promise<void>;
  command: (args: string) => Promise<void>;
};

function createHarness(cwd: string): Harness {
  const handlers = new Map<string, ((event: any, ctx: any) => unknown)[]>();
  const commands = new Map<string, (args: string, ctx: any) => unknown>();
  const pi = {
    on: (event: string, handler: (e: any, ctx: any) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (
      name: string,
      def: { handler: (args: string, ctx: any) => unknown }
    ) => {
      commands.set(name, def.handler);
    },
  } as unknown as ExtensionAPI;

  guardExtension(pi);

  const ctx = {
    cwd,
    hasUI: false,
    ui: { notify: () => {} },
  } as unknown as ExtensionContext;

  return {
    start: async () => {
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({}, ctx);
      }
    },
    call: async (command) => {
      const results = await Promise.all(
        (handlers.get("tool_call") ?? []).map((handler) =>
          handler(
            { toolName: "bash", input: { command }, toolCallId: "t1" },
            ctx
          )
        )
      );
      return results.find((r) => r && (r as ToolCallVerdict)?.block) as
        ToolCallVerdict | undefined;
    },
    result: async (command, isError = false) => {
      for (const handler of handlers.get("tool_result") ?? []) {
        await handler(
          {
            toolName: "bash",
            input: { command },
            isError,
            content: [],
            toolCallId: "t1",
          },
          ctx
        );
      }
    },
    command: async (args) => {
      await commands.get("guard")?.(args, ctx);
    },
  };
}

describe("guard extension", () => {
  let dir: string;
  let harness: Harness;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "pim-guard-test-"));
    initRepo(dir);
    harness = createHarness(dir);
    await harness.start();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("blocks pushing main explicitly", async () => {
    const verdict = await harness.call("git push origin main");
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).toContain('"main"');
  });

  test("blocks bare git push while on main", async () => {
    const verdict = await harness.call("git push");
    expect(verdict?.block).toBe(true);
  });

  test("blocks bare push origin while on main", async () => {
    const verdict = await harness.call("git push origin");
    expect(verdict?.block).toBe(true);
  });

  test("blocks pushes chained after other commands", async () => {
    const verdict = await harness.call("bun run check && git push origin main");
    expect(verdict?.block).toBe(true);
  });

  test("blocks refspec pushes targeting main", async () => {
    const verdict = await harness.call("git push origin feat/x:main");
    expect(verdict?.block).toBe(true);
  });

  test("blocks deleting main on the remote", async () => {
    const verdict = await harness.call("git push origin :main");
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).toContain("Deleting");
  });

  test("blocks push --mirror and --no-verify anywhere", async () => {
    expect((await harness.call("git push --mirror upstream"))?.block).toBe(
      true
    );
    expect(
      (await harness.call("git push --no-verify origin feat/x"))?.block
    ).toBe(true);
  });

  test("allows pushes to feature branches", async () => {
    const verdict = await harness.call("git push origin feat/x");
    expect(verdict).toBeUndefined();
  });

  test("allows force pushes to feature branches", async () => {
    const verdict = await harness.call(
      "git push --force-with-lease origin feat/x"
    );
    expect(verdict).toBeUndefined();
  });

  test("allows bare push after switching to a feature branch", async () => {
    git(dir, ["checkout", "-b", "feat/x"]);
    await harness.result("git checkout -b feat/x");
    const verdict = await harness.call("git push");
    expect(verdict).toBeUndefined();
  });

  test("allows non-git commands", async () => {
    expect(await harness.call("bun test")).toBeUndefined();
    expect(await harness.call("echo 'git push origin main'")).toBeUndefined();
  });

  test("blocks commits when HEAD moved outside the session, once", async () => {
    writeFileSync(join(dir, "other.txt"), "other");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "external commit"]);

    const first = await harness.call("git commit -m mine");
    expect(first?.block).toBe(true);
    expect(first?.reason).toContain("outside this session");

    const second = await harness.call("git commit -m mine");
    expect(second).toBeUndefined();
  });

  test("does not flag HEAD movement caused by the session itself", async () => {
    writeFileSync(join(dir, "mine.txt"), "mine");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "session commit"]);
    await harness.result("git commit -m 'session commit'");

    const verdict = await harness.call("git commit --amend -m x");
    expect(verdict).toBeUndefined();
  });

  test("respects protectedBranches override in .pi/guard.json", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ protectedBranches: ["trunk"] })
    );
    harness = createHarness(dir);
    await harness.start();

    expect(await harness.call("git push origin main")).toBeUndefined();
    expect((await harness.call("git push origin trunk"))?.block).toBe(true);
  });

  test("respects enabled:false in .pi/guard.json", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ enabled: false })
    );
    harness = createHarness(dir);
    await harness.start();

    expect(await harness.call("git push origin main")).toBeUndefined();
  });

  test("scoped protectedRemotes allow pushes to unlisted remotes", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ protectedRemotes: ["upstream"] })
    );
    harness = createHarness(dir);
    await harness.start();
    const verdict = await harness.call("git push origin main");
    expect(verdict).toBeUndefined();
  });

  test("scoped protectedRemotes still block the protected remote", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ protectedRemotes: ["upstream"] })
    );
    harness = createHarness(dir);
    await harness.start();
    const verdict = await harness.call("git push upstream main");
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).toContain("upstream");
  });

  test("scoped protectedRemotes resolve bare pushes through branch config", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ protectedRemotes: ["upstream"] })
    );
    git(dir, ["config", "branch.main.remote", "origin"]);
    harness = createHarness(dir);
    await harness.start();
    // main pushes to origin, which is not protected — allowed.
    expect(await harness.call("git push")).toBeUndefined();
    // Repoint the branch's push remote at upstream — now blocked.
    git(dir, ["config", "branch.main.remote", "upstream"]);
    const verdict = await harness.call("git push");
    expect(verdict?.block).toBe(true);
  });

  test("pushes to raw URLs stay fully protected regardless of scoping", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ protectedRemotes: ["upstream"] })
    );
    harness = createHarness(dir);
    await harness.start();
    const verdict = await harness.call(
      "git push git@github.com:example/repo.git main"
    );
    expect(verdict?.block).toBe(true);
  });

  test("no protectedRemotes key keeps every remote protected", async () => {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "guard.json"),
      JSON.stringify({ enabled: true })
    );
    harness = createHarness(dir);
    await harness.start();
    const verdict = await harness.call("git push origin main");
    expect(verdict?.block).toBe(true);
  });

  test("never throws on malformed push invocations", async () => {
    // Regression: remote.includes crashed when the remote positional could
    // not be resolved. Malformed pushes must not crash the handler — at
    // worst they are blocked, never uncaught.
    for (const cmd of [
      "git push -- force",
      "git push ''",
      "git push --mirror origin main",
    ]) {
      await harness.call(cmd); // must not throw
    }
  });

  test("/guard off disables blocking for the session", async () => {
    await harness.command("off");
    expect(await harness.call("git push origin main")).toBeUndefined();
    await harness.command("on");
    expect((await harness.call("git push origin main"))?.block).toBe(true);
  });
});

describe("escape hint in block reasons", () => {
  let dir: string;
  let harness: Harness;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "pim-guard-test-"));
    initRepo(dir);
    harness = createHarness(dir);
    await harness.start();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("protected-branch blocks tell the user about /guard off", async () => {
    const verdict = await harness.call("git push origin main");
    expect(verdict?.reason).toContain("/guard off");
    expect(verdict?.reason).toContain("user");
  });

  test("HEAD-divergence blocks do not suggest disabling the guard", async () => {
    writeFileSync(join(dir, "other.txt"), "other");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "external commit"]);

    const verdict = await harness.call("git commit -m mine");
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).not.toContain("/guard off");
  });
});
