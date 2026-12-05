export type TailStream = "stdout" | "stderr";

export const TAIL_WINDOW_BYTES = 16 * 1024;
const MAX_LINES = 5;
const MAX_CHARS = 200;
const LF = 0x0a;
const CR = 0x0d;
const PIPE_INDEX = { stdout: 0, stderr: 1 } as const;

type Pipe = {
  readonly bytes: Uint8Array;
  readonly lineEnds: number[];
  length: number;
  last: number;
};

type OrderedLine = { readonly text: string; readonly end: number };

function pipe(size: number): Pipe {
  return { bytes: new Uint8Array(size), lineEnds: [], length: 0, last: -1 };
}

export class RollingTail {
  private readonly bytes: Uint8Array;
  private readonly tags: Uint8Array;
  private readonly lastEvicted: [number | undefined, number | undefined];
  private nextByte: number;

  constructor() {
    this.bytes = new Uint8Array(TAIL_WINDOW_BYTES);
    this.tags = new Uint8Array(TAIL_WINDOW_BYTES);
    this.lastEvicted = [undefined, undefined];
    this.nextByte = 0;
  }

  push(stream: TailStream, chunk: Uint8Array): void {
    if (chunk.length === 0) {
      return;
    }
    const tag = PIPE_INDEX[stream];
    const size = Math.min(this.nextByte, TAIL_WINDOW_BYTES);
    const evicted = Math.min(
      size,
      Math.max(0, size + chunk.length - TAIL_WINDOW_BYTES)
    );
    if (evicted > 0) {
      const start = (this.nextByte - size) % TAIL_WINDOW_BYTES;
      const end = start + evicted;
      this.rememberEvicted(start, Math.min(end, TAIL_WINDOW_BYTES));
      if (end > TAIL_WINDOW_BYTES) {
        this.rememberEvicted(0, end - TAIL_WINDOW_BYTES);
      }
    }

    const skip = Math.max(0, chunk.length - TAIL_WINDOW_BYTES);
    if (skip > 0) {
      this.lastEvicted[tag] = chunk[skip - 1]!;
    }
    const at = (this.nextByte + skip) % TAIL_WINDOW_BYTES;
    const split = Math.min(chunk.length, skip + TAIL_WINDOW_BYTES - at);
    this.bytes.set(chunk.subarray(skip, split), at);
    this.tags.fill(tag, at, at + split - skip);
    if (split < chunk.length) {
      this.bytes.set(chunk.subarray(split), 0);
      this.tags.fill(tag, 0, chunk.length - split);
    }
    this.nextByte += chunk.length;
  }

  private rememberEvicted(start: number, end: number): void {
    const tags = this.tags.subarray(start, end);
    for (const tag of [0, 1] as const) {
      const index = tags.lastIndexOf(tag);
      if (index !== -1) {
        this.lastEvicted[tag] = this.bytes[start + index]!;
      }
    }
  }

  lines(includeStdout = true): readonly string[] {
    const start = Math.max(0, this.nextByte - TAIL_WINDOW_BYTES);
    const size = this.nextByte - start;
    const stdout = pipe(includeStdout ? size : 0);
    const stderr = pipe(size);
    for (let at = start; at < this.nextByte; at++) {
      const index = at % TAIL_WINDOW_BYTES;
      const target = this.tags[index] === PIPE_INDEX.stderr ? stderr : stdout;
      if (target === stdout && !includeStdout) {
        continue;
      }
      const byte = this.bytes[index]!;
      target.bytes[target.length++] = byte;
      target.last = at;
      if (byte === LF) {
        target.lineEnds.push(at);
      }
    }

    const decoder = new TextDecoder();
    const lines = [
      ...recentLines(stdout, this.lastEvicted[PIPE_INDEX.stdout], decoder),
      ...recentLines(stderr, this.lastEvicted[PIPE_INDEX.stderr], decoder),
    ];
    return lines
      .sort((a, b) => a.end - b.end)
      .slice(-MAX_LINES)
      .map(({ text }) => text);
  }
}

function recentLines(
  pipe: Pipe,
  lastEvicted: number | undefined,
  decoder: TextDecoder
): OrderedLine[] {
  if (pipe.length === 0) {
    return [];
  }
  const bytes = pipe.bytes.subarray(0, pipe.length);
  let start = 0;
  let rawLine = 0;
  if (lastEvicted !== undefined && lastEvicted !== LF) {
    const lf = bytes.indexOf(LF);
    const cr = bytes.indexOf(CR);
    // The cut may be inside an escape payload. Skip the fragment unless CR offers a progress-frame boundary.
    if (cr !== -1 && (lf === -1 || cr < lf)) {
      start = cr + 1;
    } else if (lf !== -1) {
      start = lf + 1;
      rawLine++;
    } else {
      return [];
    }
  }

  const lineEnds: number[] = [];
  const visible = decoder
    .decode(bytes.subarray(start))
    .replace(CONTROL_OR_LF, (token) => {
      if (token === "\n") {
        lineEnds.push(pipe.lineEnds[rawLine++]!);
        return token;
      }
      if (token === "\t") {
        return " ";
      }
      for (
        let lf = token.indexOf("\n");
        lf !== -1;
        lf = token.indexOf("\n", lf + 1)
      ) {
        rawLine++;
      }
      return "";
    });
  const parts = visible.split("\n");
  const pending = visibleLine(parts.pop()!);
  const complete = parts.slice(-MAX_LINES);
  const firstEnd = lineEnds.length - complete.length;
  const lines = complete.map((line, i) => ({
    text: visibleLine(line),
    end: lineEnds[firstEnd + i]!,
  }));
  if (pending) {
    lines.push({ text: pending, end: pipe.last });
  }
  return lines;
}

// Control strings, CSI, other ESC sequences, C0/C1 except CR/LF (a tab becomes a space), then standalone LF.
const CONTROL_OR_LF =
  // eslint-disable-next-line no-control-regex
  /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?|[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f]|\n/g;

function visibleLine(line: string): string {
  return clip(line.split("\r").findLast((frame) => frame.length > 0) ?? "");
}

function clip(text: string): string {
  if (text.length <= MAX_CHARS) {
    return text;
  }
  let count = 0;
  let cut = 0;
  for (const char of text) {
    if (++count > MAX_CHARS) {
      return `${text.slice(0, cut)}…`;
    }
    if (count < MAX_CHARS) {
      cut += char.length;
    }
  }
  return text;
}
