import { expect, spyOn, test } from "bun:test";
import { RollingTail, TAIL_WINDOW_BYTES } from "./RollingTail";

const bytes = (text: string): Uint8Array => Buffer.from(text);

test("keeps the newest five lines across both pipes in drain order", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes("one\ntwo\nthree\n"));
  tail.push("stderr", bytes("four\n"));
  tail.push("stdout", bytes("fi"));
  tail.push("stderr", bytes("six\n"));
  expect(tail.lines()).toEqual(["two", "three", "four", "fi", "six"]);
  tail.push("stdout", bytes("ve\nseven\n"));
  expect(tail.lines()).toEqual(["three", "four", "six", "five", "seven"]);
  tail.push("stderr", bytes("\n"));
  expect(tail.lines()).toEqual(["four", "six", "five", "seven", ""]);
});

test("promotes clipped stdout on new bytes even after stderr arrives", () => {
  const tail = new RollingTail();
  const clipped = `${"x".repeat(199)}…`;
  tail.push("stdout", bytes("x".repeat(201)));
  tail.push("stderr", bytes("error\n"));
  expect(tail.lines()).toEqual([clipped, "error"]);
  tail.push("stdout", bytes("more"));
  expect(tail.lines()).toEqual(["error", clipped]);
});

test("a tab separates fields as a space", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes("M\tfile.ts\nok  \tpkg\t0.1s\n"));
  expect(tail.lines()).toEqual(["M file.ts", "ok   pkg 0.1s"]);
});

test("CR keeps the latest visible frame through empty or control-only frames", () => {
  const tail = new RollingTail();
  tail.push("stderr", bytes("start\r\nlong progress 10%\r"));
  expect(tail.lines()).toEqual(["start", "long progress 10%"]);
  tail.push("stderr", bytes("\x1b[K90%\r\r\x1b[K\x00\r"));
  expect(tail.lines()).toEqual(["start", "90%"]);
  tail.push("stderr", bytes("\r\n"));
  expect(tail.lines()).toEqual(["start", "90%"]);
});

test.each([
  {
    name: "ANSI and UTF-8",
    input: bytes(
      "\x1b[31m\x1b]8;;url\x1b\\link🌱\x1b]8;;\x07\x1b(B\x00\x7f\u0085\n"
    ),
    expected: ["link🌱"],
  },
  {
    name: "CR and incomplete escapes",
    input: bytes("one\x1b[32\ntwo\x1b]hidden\rthree\x1b\n"),
    expected: ["one", "two"],
  },
  {
    name: "DCS with embedded CR and LF",
    input: bytes("start\x1bPpayload\nSECRET\rOTHER\x1b\\end\n"),
    expected: ["startend"],
  },
  {
    name: "APC with a BEL terminator",
    input: bytes("start\x1b_payload\r\n\x07end\n"),
    expected: ["startend"],
  },
  {
    name: "malformed UTF-8",
    input: Buffer.concat([
      bytes("bad"),
      Uint8Array.of(0xf0, 0x9f),
      bytes("\nok\n"),
    ]),
    expected: ["bad�", "ok"],
  },
])("chunk splits match one-shot input: $name", ({ input, expected }) => {
  const whole = new RollingTail();
  whole.push("stdout", input);
  expect(whole.lines()).toEqual(expected);
  for (let i = 0; i <= input.length; i++) {
    const split = new RollingTail();
    split.push("stdout", input.subarray(0, i));
    split.lines();
    split.push("stdout", input.subarray(i));
    expect(split.lines()).toEqual(expected);
  }
});

test("reassembles ANSI and UTF-8 separately for each pipe", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes("\x1b[3"));
  tail.push("stderr", bytes("error\x00\x08\x7f\u0085\n"));
  tail.push("stdout", bytes("1mlink "));
  const emoji = bytes("🌱");
  tail.push("stdout", emoji.subarray(0, 2));
  tail.push("stderr", bytes("warning\n"));
  tail.push("stdout", emoji.subarray(2));
  expect(tail.lines()).toEqual(["error", "warning", "link 🌱"]);
});

test("clips only visible overflow and counts Unicode code points", () => {
  const tail = new RollingTail();
  const ascii = "a".repeat(200);
  const unicode = `${"a".repeat(198)}🌱🌱`;
  tail.push("stdout", bytes(`${ascii}\x1b[0m\r\n${unicode}`));
  expect(tail.lines()).toEqual([ascii, unicode]);
  tail.push("stdout", bytes("b"));
  expect(tail.lines()).toEqual([ascii, `${"a".repeat(198)}🌱…`]);
  tail.push("stdout", bytes("\rdone"));
  expect(tail.lines()).toEqual([ascii, "done"]);
});

test("drops the partial first line cut mid-UTF-8, independently for each pipe", () => {
  const tail = new RollingTail();
  tail.push(
    "stdout",
    bytes(`🌱${"\x1b]".repeat((TAIL_WINDOW_BYTES - 10) / 2)}\n`)
  );
  const stderr = bytes("err\n");
  tail.push("stderr", stderr);
  stderr.fill(0);
  tail.push("stdout", bytes("ok\n"));
  expect(tail.lines()).toEqual(["err", "ok"]);
});

test("orders lines by visible LF even when a later LF is hidden in an escape", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes("start\n\x1bPpayload"));
  tail.push("stderr", bytes("err\n"));
  tail.push("stdout", bytes("\nSECRET\x1b\\"));
  expect(tail.lines()).toEqual(["start", "err"]);
});

test.each([
  { name: "without wrapping", prefix: 0 },
  { name: "across the ring wrap", prefix: TAIL_WINDOW_BYTES - 4 },
])(
  "retains first lines when both pipes were cut after LF $name",
  ({ prefix }) => {
    const tail = new RollingTail();
    tail.push("stdout", bytes("x".repeat(prefix)));
    tail.push("stdout", bytes("old\n"));
    tail.push("stderr", bytes("old err\n"));
    tail.push("stdout", bytes("keep\n"));
    tail.push("stderr", bytes("keep err\n"));
    tail.push("stdout", bytes("x".repeat(TAIL_WINDOW_BYTES - 14)));
    expect(tail.lines()).toEqual(["keep", "keep err", `${"x".repeat(199)}…`]);
  }
);

test("uses the byte just before an oversized chunk's retained suffix", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes(`old\nkeep\n${"x".repeat(TAIL_WINDOW_BYTES - 5)}`));
  expect(tail.lines()).toEqual(["keep", `${"x".repeat(199)}…`]);
});

test("omits the cut first line without CR, which might be escape payload", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes(`\x1b]0;${"p".repeat(TAIL_WINDOW_BYTES + 1)}`));
  expect(tail.lines()).toEqual([]);
  tail.push("stdout", bytes("\x07\nshown\n"));
  expect(tail.lines()).toEqual(["shown"]);
});

test("restarts a cut progress line at CR without treating a later line's CR as its boundary", () => {
  const tail = new RollingTail();
  tail.push("stdout", bytes(`${"x".repeat(TAIL_WINDOW_BYTES)}\r50%\r75%`));
  expect(tail.lines()).toEqual(["75%"]);
  tail.push("stdout", bytes("\nnext\r\n"));
  expect(tail.lines()).toEqual(["75%", "next"]);

  const noFrame = new RollingTail();
  noFrame.push("stdout", bytes(`${"x".repeat(TAIL_WINDOW_BYTES)}\nnext\r\n`));
  expect(noFrame.lines()).toEqual(["next"]);
});

const MiB = 1024 * 1024;

test.each([
  { name: "8 MiB of CR", input: () => Buffer.alloc(8 * MiB, "\r"), lines: [] },
  {
    name: "8 MiB of OSC payload",
    input: () => bytes(`\x1b]${"x".repeat(8 * MiB)}\x07\nshown\n`),
    lines: ["shown"],
  },
  {
    name: "a 64 MiB single line",
    input: () => Buffer.alloc(64 * MiB, "x"),
    lines: [],
  },
  {
    name: "a million short lines",
    input: () =>
      bytes(`${"old\n".repeat(999_995)}one\ntwo\nthree\nfour\nfive\npart`),
    lines: ["two", "three", "four", "five", "part"],
  },
])(
  "records $name without decoding and parses only the window at a tick",
  ({ input, lines }) => {
    const tail = new RollingTail();
    const chunk = input();
    const decode = spyOn(TextDecoder.prototype, "decode");
    try {
      tail.push("stdout", chunk);
      expect(decode).not.toHaveBeenCalled();
      expect(tail.lines()).toEqual(lines);
      const decoded = decode.mock.calls.reduce(
        (sum, [bytes]) => sum + (bytes?.byteLength ?? 0),
        0
      );
      expect(decoded).toBeLessThanOrEqual(TAIL_WINDOW_BYTES);
    } finally {
      decode.mockRestore();
    }
  }
);
