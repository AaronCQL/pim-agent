import { describe, expect, test } from "bun:test";
import {
  analyzePushArgs,
  classifyGitCommands,
  commandMayMoveHead,
  splitShellSegments,
  tokenize,
} from "./gitparse";

describe("splitShellSegments", () => {
  test("splits on top-level operators", () => {
    expect(splitShellSegments("ls; git push && echo done | cat")).toEqual([
      "ls",
      "git push",
      "echo done",
      "cat",
    ]);
  });

  test("keeps operators inside quotes", () => {
    expect(splitShellSegments("echo 'a;b' && echo \"c|d\"")).toEqual([
      "echo 'a;b'",
      'echo "c|d"',
    ]);
  });

  test("handles escaped separators", () => {
    expect(splitShellSegments("echo a\\;b ; ls")).toEqual(["echo a\\;b", "ls"]);
  });
});

describe("tokenize", () => {
  test("strips quotes but keeps content", () => {
    expect(tokenize("git commit -m 'hello world'")).toEqual([
      "git",
      "commit",
      "-m",
      "hello world",
    ]);
  });

  test("empty quoted string is still a token", () => {
    expect(tokenize("echo ''")).toEqual(["echo", ""]);
  });
});

describe("classifyGitCommands", () => {
  test("classifies push, commit, and other git commands", () => {
    expect(classifyGitCommands("git push origin main")).toEqual([
      { kind: "push", args: ["origin", "main"] },
    ]);
    expect(classifyGitCommands("git commit -m x")).toEqual([
      { kind: "commit" },
    ]);
    expect(classifyGitCommands("git status")).toEqual([{ kind: "other" }]);
  });

  test("finds git commands in chained shell strings", () => {
    const kinds = classifyGitCommands(
      "bun test && git add -A ; git commit -m x && git push origin main"
    ).map((c) => c.kind);
    expect(kinds).toEqual(["other", "commit", "push"]);
  });

  test("ignores git-like strings inside quotes", () => {
    expect(classifyGitCommands("echo 'git push origin main'")).toEqual([]);
    expect(classifyGitCommands('git commit -m "git push origin main"')).toEqual(
      [{ kind: "commit" }]
    );
  });

  test("skips environment variable prefixes", () => {
    expect(classifyGitCommands("GIT_TRACE=1 git push origin x")).toEqual([
      { kind: "push", args: ["origin", "x"] },
    ]);
  });

  test("handles global flags before the subcommand", () => {
    expect(classifyGitCommands("git -C /tmp/repo push origin x")).toEqual([
      { kind: "push", args: ["origin", "x"] },
    ]);
  });

  test("does not match non-git commands", () => {
    expect(classifyGitCommands("gh pr create --fill")).toEqual([]);
    expect(classifyGitCommands("gitk --all")).toEqual([]);
  });
});

describe("analyzePushArgs", () => {
  test("extracts simple branch targets", () => {
    const analysis = analyzePushArgs(["origin", "main"]);
    expect(analysis.targets).toEqual([{ ref: "main", deletion: false }]);
    expect(analysis.force).toBe(false);
  });

  test("bare push has an empty target list", () => {
    const analysis = analyzePushArgs([]);
    expect(analysis.targets).toEqual([]);
  });

  test("remote-only push has an empty target list", () => {
    expect(analyzePushArgs(["origin"]).targets).toEqual([]);
  });

  test("force flags are detected", () => {
    expect(analyzePushArgs(["-f", "origin", "x"]).force).toBe(true);
    expect(analyzePushArgs(["--force-with-lease", "origin", "x"]).force).toBe(
      true
    );
  });

  test("mirror and no-verify are detected", () => {
    expect(analyzePushArgs(["--mirror", "origin"]).mirror).toBe(true);
    expect(analyzePushArgs(["--no-verify", "origin", "x"]).noVerify).toBe(true);
  });

  test("refspec dest is the target", () => {
    expect(analyzePushArgs(["origin", "feat/x:main"]).targets).toEqual([
      { ref: "main", deletion: false },
    ]);
  });

  test("delete refspecs are deletions", () => {
    expect(analyzePushArgs(["origin", ":main"]).targets).toEqual([
      { ref: "main", deletion: true },
    ]);
    expect(analyzePushArgs(["origin", "--delete", "main"]).targets).toEqual([
      { ref: "main", deletion: true },
    ]);
  });

  test("refs/heads/ prefix is stripped", () => {
    expect(analyzePushArgs(["origin", "HEAD:refs/heads/main"]).targets).toEqual(
      [{ ref: "main", deletion: false }]
    );
  });

  test("upstream flag does not swallow positionals", () => {
    expect(analyzePushArgs(["-u", "origin", "feat/x"]).targets).toEqual([
      { ref: "feat/x", deletion: false },
    ]);
  });

  test("value flags consume their argument", () => {
    expect(
      analyzePushArgs(["-o", "ci.skip", "origin", "main"]).targets
    ).toEqual([{ ref: "main", deletion: false }]);
  });

  test("unknown flags make targets ambiguous", () => {
    expect(
      analyzePushArgs(["--some-new-flag", "origin", "main"]).targets
    ).toBeNull();
  });
});

describe("commandMayMoveHead", () => {
  test("matches head-mutating git commands", () => {
    expect(commandMayMoveHead("git commit -m x")).toBe(true);
    expect(commandMayMoveHead("git checkout -b feat")).toBe(true);
    expect(commandMayMoveHead("git pull --rebase")).toBe(true);
    expect(commandMayMoveHead("bun test && git merge main")).toBe(true);
  });

  test("does not match read-only commands", () => {
    expect(commandMayMoveHead("git status")).toBe(false);
    expect(commandMayMoveHead("git log --oneline")).toBe(false);
    expect(commandMayMoveHead("git push origin x")).toBe(false);
  });
});
