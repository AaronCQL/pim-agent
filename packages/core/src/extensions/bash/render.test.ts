import { describe, expect, test } from "bun:test";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { ToolViewInput } from "../../shared/Tools";
import { AnsiPainter } from "../../view/AnsiPainter";
import { bashResultView, bashView } from "./render";
import type { BashDetails, BashLiveDetails, bashSchema } from "./schema";

type Input = ToolViewInput<typeof bashSchema, BashDetails | BashLiveDetails>;

function tracingTheme(): {
  readonly theme: Theme;
  readonly calls: { readonly color: ThemeColor; readonly text: string }[];
} {
  const calls: { color: ThemeColor; text: string }[] = [];
  return {
    calls,
    theme: {
      fg: (color: ThemeColor, text: string) => {
        calls.push({ color, text });
        return `<${color}>${text}</${color}>`;
      },
    } as unknown as Theme,
  };
}

const cwd = "/work/repo";

function input(args: unknown, text?: string): Input {
  return {
    args: args as Input["args"],
    result:
      text === undefined
        ? undefined
        : ({
            content: [{ type: "text", text }],
            details: {
              exitCode: 0,
              signal: null,
              durationMs: 3,
              timedOut: false,
              aborted: false,
              stdout: { totalBytes: 0, truncated: false, path: null },
              stderr: { totalBytes: 0, truncated: false, path: null },
            },
          } as Input["result"]),
    cwd,
    isPartial: false,
  };
}

function paintTitle(args: unknown, themed = tracingTheme()): string {
  return AnsiPainter.paint(bashView(input(args)).title, themed.theme).join(" ");
}

function paintBody(args: unknown, text?: string): string {
  return AnsiPainter.paint(
    bashView(input(args, text)).body ?? [],
    tracingTheme().theme
  ).join("\n");
}

describe("bashView title", () => {
  test("renders the command verbatim and unstyled", () => {
    const themed = tracingTheme();
    expect(paintTitle({ command: "bun run check" }, themed)).toBe(
      "bun run check"
    );
    expect(themed.calls).toEqual([]);
  });

  test("keeps a multi-line command on separate lines", () => {
    expect(paintTitle({ command: "for f in a b; do\n  echo $f\ndone" })).toBe(
      "for f in a b; do\n  echo $f\ndone"
    );
  });

  test.each([{}, undefined, { command: "" }, { command: 42 }])(
    "placeholder for args %j",
    (args) => {
      expect(paintTitle(args)).toBe("...");
    }
  );
});

describe("bashView body", () => {
  test("paints the formatted result verbatim and unstyled", () => {
    expect(paintBody({ command: "echo hi" }, "Exit code: 0\nstdout:\nhi")).toBe(
      "Exit code: 0\nstdout:\nhi"
    );
  });

  test("shows the live window only in the partial summary", () => {
    const call = input({ command: "make" });
    const running: Input = {
      ...call,
      isPartial: true,
      result: {
        content: [],
        details: {
          live: { lines: ["a", "b", "c", "d", "e"], elapsedMs: 2500 },
        },
      },
    };
    expect(bashView({ ...call, isPartial: true }).summary).toBeUndefined();
    expect(bashView(running).summary).toEqual([
      { kind: "text", text: "Running · 2s", tone: "muted" },
      { kind: "text", text: "a\nb\nc\nd\ne" },
    ]);
    expect(bashView(running).body).toBeUndefined();
    const final = bashView(
      input({ command: "make" }, "Exit code: 0\nstdout:\ndone")
    );
    expect(final.summary).toBeUndefined();
    expect(final.title).toEqual(bashView(running).title);
    expect(final.body).toEqual([
      { kind: "text", text: "Exit code: 0\nstdout:\ndone" },
    ]);
  });
});

describe("bashView on stdout that is a picture", () => {
  const details = {
    exitCode: 0,
    signal: null,
    durationMs: 3,
    timedOut: false,
    aborted: false,
    stdout: { totalBytes: 2560, truncated: false, path: null },
    stderr: { totalBytes: 0, truncated: false, path: null },
    image: {
      sha256: "a".repeat(64),
      mimeType: "image/png",
      width: 40,
      height: 30,
      bytes: 2560,
      resized: false,
      frames: 1,
    },
  } satisfies BashDetails;

  test("draws the picture above the command's own output", () => {
    const view = bashView({
      args: { command: "grim -" } as Input["args"],
      result: {
        content: [{ type: "text", text: "Exit code: 0" }],
        details,
      } as Input["result"],
      cwd,
      isPartial: false,
    });
    expect(view.body).toEqual([
      {
        kind: "image",
        sha256: "a".repeat(64),
        mimeType: "image/png",
        width: 40,
        height: 30,
        bytes: 2560,
        alt: "grim -",
      },
      {
        kind: "kv",
        pairs: [
          ["dimensions", "40x30"],
          ["size", "2.5 KB"],
        ],
      },
      { kind: "text", text: "Exit code: 0" },
    ]);
  });
});

describe("bash job rows", () => {
  const spawn = {
    action: "spawn",
    jobId: "call-1",
    handle: "B1",
    command: "npm run build",
    sessionId: "s",
    owner: { hostname: "h", pid: 1 },
    stdoutPath: "/tmp/out",
    stderrPath: "/tmp/err",
  } as const;

  function spawned(command: string) {
    return bashView({
      args: { command } as Input["args"],
      result: {
        content: [{ type: "text", text: "Started bash job B1 (pgid 9)." }],
        details: { ...spawn, command },
      } as unknown as Input["result"],
      cwd,
      isPartial: false,
    });
  }

  function paint(blocks: Parameters<typeof AnsiPainter.paint>[0]): string {
    return AnsiPainter.paint(blocks, tracingTheme().theme).join("\n");
  }

  test("a detached call reads like a started subagent, without the model's text", () => {
    const view = spawned("npm run build");
    expect(view.labelTone).toBeUndefined();
    expect(paint(view.title)).toBe(
      "B1<muted> ⬝ </muted><muted>started</muted><muted> ⬝ </muted>npm run build"
    );
    expect(view.body).toBeUndefined();
  });

  test("a shortened command keeps the full one behind the row", () => {
    const command = `for f in *.ts; do\n  ${"x".repeat(80)}\ndone`;
    const view = spawned(command);
    expect(paint(view.title)).toEndWith(
      "for f in *.ts; do xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…"
    );
    expect(view.body).toEqual([{ kind: "text", text: command, tone: "muted" }]);
  });

  const job = { jobId: "call-1", handle: "B1", command: "npm test" };

  test("a done result shows how long it ran and, expanded, a foreground call's body", () => {
    const view = bashResultView(
      {
        ...job,
        state: "done",
        durationMs: 72_000,
        output: "Exit code: 0\nstdout:\nok",
      },
      "[bash job B1 done]\nExit code: 0\nstdout:\nok\nstdout log: /tmp/out"
    );
    expect(view.labelTone).toBeUndefined();
    expect(paint(view.title)).toBe(
      "B1<muted> ⬝ </muted><muted>1m 12s</muted><muted> ⬝ </muted>npm test"
    );
    expect(view.body).toEqual([
      { kind: "text", text: "Exit code: 0\nstdout:\nok" },
    ]);
  });

  test("a failed result names the state, not the exit code", () => {
    const view = bashResultView(
      { ...job, state: "failed", durationMs: 8000, output: "1 test failed" },
      "[bash job B1 failed]\nExit code: 1\nstdout:\n1 test failed"
    );
    expect(view.labelTone).toBe("error");
    expect(paint(view.title)).toBe(
      "B1<muted> ⬝ </muted><error>failed</error><muted> ⬝ </muted><muted>8s</muted><muted> ⬝ </muted>npm test"
    );
  });

  test("a result without output, from before it was recorded, drops only the header", () => {
    const view = bashResultView(
      { ...job, state: "interrupted" },
      "[bash job B1 interrupted]\nThe job's owner is gone."
    );
    expect(paint(view.title)).toBe(
      "B1<muted> ⬝ </muted><error>interrupted</error><muted> ⬝ </muted>npm test"
    );
    expect(view.body).toEqual([
      { kind: "text", text: "The job's owner is gone." },
    ]);
  });
});
