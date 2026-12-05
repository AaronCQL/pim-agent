import { open, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { BashJobLogs } from "#core/extensions/bash/BashJob";
import { SpillCache } from "#core/shared/SpillCache";

type Stream = "stdout" | "stderr";

export type BashOutput = {
  readonly stream: Stream;
  readonly text: string;
  /** Set when the text replaces what was sent before. */
  readonly from?: number;
};

/** A first look, or a writer faster than the poll, starts this far from the end. */
const WINDOW_BYTES = 256 * 1024;
const POLL_MS = 500;
const LF = 0x0a;

type Cursor = {
  readonly stream: Stream;
  readonly path: string;
  /** Bytes sent so far; undefined until the first read. */
  offset: number | undefined;
  decoder: TextDecoder;
};

/** Follows a bash job's two logs: the last window of each, then what is appended, polled while `ready`. */
export class BashWatch {
  private readonly cursors: readonly Cursor[];
  private readonly send: (output: BashOutput) => void;
  private readonly ready: () => boolean;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  private constructor(
    cursors: readonly Cursor[],
    send: (output: BashOutput) => void,
    ready: () => boolean
  ) {
    this.cursors = cursors;
    this.send = send;
    this.ready = ready;
  }

  /** Rejects when neither log can be read: never recorded, outside the spill cache, or swept. */
  public static async start(
    logs: BashJobLogs,
    send: (output: BashOutput) => void,
    ready: () => boolean
  ): Promise<BashWatch> {
    const cursors: Cursor[] = [];
    for (const [stream, path] of [
      ["stdout", logs.stdoutPath],
      ["stderr", logs.stderrPath],
    ] as const) {
      if (path !== null && isSpillFile(path) && (await sizeOf(path)) !== null) {
        cursors.push({
          stream,
          path,
          offset: undefined,
          decoder: new TextDecoder(),
        });
      }
    }
    if (cursors.length === 0) {
      throw new Error("the job's logs are gone");
    }
    const watch = new BashWatch(cursors, send, ready);
    await watch.poll();
    return watch;
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async poll(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.ready()) {
      for (const cursor of this.cursors) {
        await this.read(cursor);
      }
    }
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.poll(), POLL_MS);
    }
  }

  private async read(cursor: Cursor): Promise<void> {
    const size = (await sizeOf(cursor.path)) ?? 0;
    const offset = cursor.offset;
    if (offset === size) {
      return;
    }
    // A first read, a log that shrank, or more than a window since the last poll: start over near the end.
    const restart =
      offset === undefined || size < offset || size - offset > WINDOW_BYTES;
    const from = restart ? Math.max(0, size - WINDOW_BYTES) : offset;
    const bytes = await readRange(cursor.path, from, size);
    if (this.stopped || bytes === null) {
      return;
    }
    cursor.offset = from + bytes.length;
    if (!restart) {
      const text = cursor.decoder.decode(bytes, { stream: true });
      if (text !== "") {
        this.send({ stream: cursor.stream, text });
      }
      return;
    }
    // Mid-file, begin at a line start so the first line is whole.
    const newline = from === 0 ? -1 : bytes.indexOf(LF);
    const skip = newline === -1 ? 0 : newline + 1;
    cursor.decoder = new TextDecoder();
    this.send({
      stream: cursor.stream,
      text: cursor.decoder.decode(bytes.subarray(skip), { stream: true }),
      from: from + skip,
    });
  }
}

/** Defense in depth: the session names the path, but only spill files are ever read. */
function isSpillFile(path: string): boolean {
  return dirname(resolve(path)) === resolve(SpillCache.dir());
}

async function sizeOf(path: string): Promise<number | null> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

async function readRange(
  path: string,
  from: number,
  to: number
): Promise<Uint8Array | null> {
  try {
    const file = await open(path, "r");
    try {
      const bytes = new Uint8Array(to - from);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, from);
      return bytes.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
