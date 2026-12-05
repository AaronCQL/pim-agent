import { describe, expect, test } from "bun:test";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { ToolViewInput } from "../../shared/Tools";
import { AnsiPainter } from "../../view/AnsiPainter";
import { bashView } from "./render";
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
