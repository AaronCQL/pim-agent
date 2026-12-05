import { stat } from "node:fs/promises";

import { type ImageMimeType, Images } from "../../shared/Images";
import { Shutdown } from "../../shared/Shutdown";
import { SpillCache } from "../../shared/SpillCache";
import { StreamCapture } from "./capture";
import { isErrorResult } from "./format";
import { normaliseStdoutImage } from "./image";
import { MemoryCap, type MemoryScope } from "./MemoryCap";
import { RollingTail, type TailStream } from "./RollingTail";
import { StreamSpool } from "./StreamSpool";
import {
  type BashCommandResult,
  type BashLiveDetails,
  type CapturedStream,
  DRAIN_GRACE_MS,
  KILL_GRACE_MS,
} from "./schema";

type Reader = ReadableStreamDefaultReader<Uint8Array>;

type BashProcess = Pick<
  Bun.Subprocess,
  "pid" | "exited" | "exitCode" | "signalCode"
>;

const activeGroups = new Map<BashProcess, MemoryScope | null>();

const LIVE_INTERVAL_MS = 500;
const LIVE_IDLE_TICK_MS = 5000;
const LOG_REFRESH_MS = 60 * 60 * 1000;

const COMMAND_VAR = "PIM_BASH_COMMAND";
// The command goes via env, not argv, so `pkill -f <target>` inside it can't match this shell.
// oom_score_adj makes the command the OOM killer's first victim, not pim.
const RUNNER = `{ echo 500 > /proc/self/oom_score_adj; } 2>/dev/null; __pim_command=$${COMMAND_VAR}; unset ${COMMAND_VAR}; eval "$__pim_command"`;

function killAllActiveBashGroups(): void {
  const units: string[] = [];
  for (const [proc, scope] of activeGroups) {
    signalGroup(proc, "SIGKILL");
    if (scope) {
      units.push(scope.unit);
    }
  }
  activeGroups.clear();
  MemoryCap.stopOnExit(units);
}

function drain(
  reader: Reader | null,
  cap: StreamCapture,
  spool: StreamSpool,
  stream: TailStream,
  tail: RollingTail,
  onChunk?: (chunk: Uint8Array) => void
) {
  let stopped = false;
  let closed = false;
  let eof = reader === null;
  const consumed = consume();

  async function consume(): Promise<void> {
    try {
      while (reader && !stopped) {
        const next = await reader.read();
        if (stopped) {
          break;
        }
        if (next.done) {
          eof = true;
          break;
        }
        cap.push(next.value);
        tail.push(stream, next.value);
        onChunk?.(next.value);
        await spool.write(next.value);
      }
    } catch {
      spool.markIncomplete();
    } finally {
      reader?.releaseLock();
    }
  }

  return {
    async close(): Promise<void> {
      await consumed;
      await spool.close();
      closed = true;
      await spool.touch();
    },
    get eof() {
      return eof;
    },
    stop(): boolean {
      if (closed) {
        return !eof;
      }
      stopped = true;
      spool.markIncomplete();
      cancelReader(reader);
      return true;
    },
  };
}

/** Sniffs the leading bytes only. Over the size cap, stdout is treated as text. */
export function sniffStdoutImage(cap: StreamCapture): ImageMimeType | null {
  if (
    cap.totalBytes < Images.SNIFF_BYTES ||
    cap.totalBytes > Images.MAX_SOURCE_BYTES
  ) {
    return null;
  }
  return Images.sniff(cap.lead(Images.SNIFF_BYTES));
}

function signalGroup(proc: BashProcess, sig: NodeJS.Signals): void {
  try {
    process.kill(-proc.pid, sig);
  } catch {
    try {
      if (proc.exitCode === null && proc.signalCode === null) {
        process.kill(proc.pid, sig);
      }
    } catch {}
  }
}

function getReader(
  stream: ReadableStream<Uint8Array> | undefined
): Reader | null {
  return stream ? stream.getReader() : null;
}

function startLiveUpdates(
  tail: RollingTail,
  stdout: StreamCapture,
  onLive: (details: BashLiveDetails) => void,
  timeoutMs: number,
  ended: () => boolean
): () => void {
  const startedAt = performance.now();
  const deadline = startedAt + timeoutMs;
  let stopped = false;
  let previous: readonly string[] = [];
  let lastSentMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    if (stopped || ended() || now >= deadline) {
      return;
    }
    const elapsedMs = Math.floor(now - startedAt);
    const showStdout = !Images.couldBeImage(stdout.lead(Images.SNIFF_BYTES));
    const lines = tail.lines(showStdout);
    const changed =
      lines.length !== previous.length ||
      lines.some((line, i) => line !== previous[i]);
    if (changed || elapsedMs - lastSentMs >= LIVE_IDLE_TICK_MS) {
      previous = lines;
      lastSentMs = elapsedMs;
      try {
        onLive({ live: { lines, elapsedMs } });
      } catch (error) {
        stop();
        console.warn("[bash] live update failed:", error);
      }
    }
  }, LIVE_INTERVAL_MS);
  function stop(): void {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}

type After = (ms: number, callback: () => void) => () => void;

const after: After = (ms, callback) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

export type RunningBash = {
  readonly pgid: number;
  readonly startedAt: number;
  readonly stdoutPath: string | null;
  readonly stderrPath: string | null;
  readonly preview: () => readonly string[];
  readonly settled: Promise<BashCommandResult>;
  readonly stop: () => void;
};

type Detach<T> = {
  readonly waitMs: number;
  readonly accept: (run: RunningBash) => T | undefined;
};

type ForegroundResult<T> =
  | { readonly kind: "settled"; readonly result: BashCommandResult }
  | { readonly kind: "detached"; readonly value: T };

type RunningCommand = {
  readonly foreground: <T>(
    signal: AbortSignal | undefined,
    onLive?: (details: BashLiveDetails) => void,
    detach?: Detach<T>
  ) => Promise<ForegroundResult<T>>;
};

type End = "exited" | "timeout" | "aborted";

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminate(
  proc: BashProcess,
  scope: MemoryScope | null
): Promise<void> {
  signalGroup(proc, "SIGTERM");
  const force = Promise.withResolvers<void>();
  const cancel = after(KILL_GRACE_MS, () => {
    signalGroup(proc, "SIGKILL");
    force.resolve();
  });
  try {
    await proc.exited;
    if (groupExists(proc.pid)) {
      await force.promise;
    }
  } finally {
    cancel();
    if (scope) {
      await MemoryCap.stop(scope.unit);
    }
  }
}

function cancelReader(reader: Reader | null): void {
  try {
    void reader?.cancel().catch(() => {});
  } catch {}
}

/** Async and bounded: `Bun.file().exists()` stats synchronously, and a stalled cache mount must not hold the result. */
async function logKept(
  path: string
): Promise<"kept" | "removed" | "unavailable"> {
  const checked = stat(path).then(
    () => "kept" as const,
    (err: unknown) =>
      (err as NodeJS.ErrnoException).code === "ENOENT"
        ? ("removed" as const)
        : ("unavailable" as const)
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"unavailable">((resolve) => {
    timer = setTimeout(() => resolve("unavailable"), DRAIN_GRACE_MS);
  });
  try {
    return await Promise.race([checked, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function finishStream(
  stream: CapturedStream,
  spool: StreamSpool,
  keepLog: boolean
): Promise<CapturedStream> {
  if (!keepLog && !stream.truncated) {
    void spool.discard();
    return stream;
  }
  if (spool.path) {
    const kept = await logKept(spool.path);
    if (kept !== "kept") {
      return { ...stream, lost: kept };
    }
  }
  return {
    ...stream,
    path: spool.path,
    ...(spool.incomplete ? { incomplete: true } : {}),
  };
}

export async function startBashCommand(
  command: string,
  timeoutMs: number,
  cwd: string,
  signal?: AbortSignal,
  clock = { now: () => performance.now(), after }
): Promise<RunningCommand> {
  const scope = await MemoryCap.scope();
  const [out, err] = await Promise.all([
    SpillCache.create("bash", "out"),
    SpillCache.create("bash", "err"),
  ]);
  const stdoutSpool = new StreamSpool(out);
  const stderrSpool = new StreamSpool(err);
  const startedAt = Date.now();
  const launch = clock.now();
  const deadline = launch + timeoutMs;
  const proc = (() => {
    try {
      if (signal?.aborted) {
        throw new Error("Command aborted before execution.");
      }
      return Bun.spawn({
        cmd: [
          "setsid",
          ...(scope?.argv ?? []),
          "bash",
          "-lc",
          (scope?.prelude ?? "") + RUNNER,
        ],
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, [COMMAND_VAR]: command },
      });
    } catch (error) {
      for (const spool of [stdoutSpool, stderrSpool]) {
        void spool.close().then(() => spool.discard());
      }
      throw error;
    }
  })();
  activeGroups.set(proc, scope);
  Shutdown.onExit(killAllActiveBashGroups, { first: true });

  const stdoutCap = new StreamCapture();
  const stderrCap = new StreamCapture();
  const tail = new RollingTail();
  let imageBytes: Uint8Array | undefined = new Uint8Array();
  const stdoutDrain = drain(
    getReader(proc.stdout),
    stdoutCap,
    stdoutSpool,
    "stdout",
    tail,
    captureImage
  );
  const stderrDrain = drain(
    getReader(proc.stderr),
    stderrCap,
    stderrSpool,
    "stderr",
    tail
  );

  function captureImage(chunk: Uint8Array): void {
    if (!imageBytes) {
      return;
    }
    const size = stdoutCap.totalBytes;
    if (
      size > Images.MAX_SOURCE_BYTES ||
      !Images.couldBeImage(stdoutCap.lead(Images.SNIFF_BYTES))
    ) {
      imageBytes = undefined;
      return;
    }
    if (size > imageBytes.length) {
      const next = new Uint8Array(
        Math.min(Images.MAX_SOURCE_BYTES, Math.max(size, imageBytes.length * 2))
      );
      next.set(imageBytes);
      imageBytes = next;
    }
    imageBytes.set(chunk, size - chunk.length);
  }
  const terminal = Promise.withResolvers<End>();
  let end: End | undefined;
  let detached = false;
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  function finish(reason: End): void {
    if (end === undefined) {
      end = reason;
      terminal.resolve(reason);
    }
  }
  void proc.exited.then(() => finish("exited"), terminal.reject);
  const cancelTimeout = clock.after(Math.max(0, deadline - clock.now()), () =>
    finish(exited() ? "exited" : "timeout")
  );
  let cancelRefresh = clock.after(LOG_REFRESH_MS, refreshLogs);
  async function refreshLogs(): Promise<void> {
    await Promise.all([stdoutSpool.touch(), stderrSpool.touch()]);
    if (activeGroups.has(proc)) {
      cancelRefresh = clock.after(LOG_REFRESH_MS, refreshLogs);
    }
  }
  const settled = settle();
  const run: RunningBash = {
    pgid: proc.pid,
    startedAt,
    stdoutPath: stdoutSpool.path,
    stderrPath: stderrSpool.path,
    preview: () => tail.lines(),
    settled,
    stop: () => finish(exited() ? "exited" : "aborted"),
  };

  async function foreground<T>(
    signal: AbortSignal | undefined,
    onLive?: (details: BashLiveDetails) => void,
    detach?: Detach<T>
  ): Promise<ForegroundResult<T>> {
    const onAbort = () => {
      if (!detached) {
        run.stop();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
    const stopLive =
      onLive &&
      startLiveUpdates(
        tail,
        stdoutCap,
        onLive,
        timeoutMs,
        () => end !== undefined || detached
      );
    const handoff = Promise.withResolvers<T>();
    let cancelWait: (() => void) | undefined;
    function attempt(): void {
      if (detach === undefined || end !== undefined || exited()) {
        return;
      }
      if (clock.now() >= deadline) {
        finish("timeout");
        return;
      }
      if (!groupExists(proc.pid)) {
        cancelWait = after(1, attempt);
        return;
      }
      detached = true;
      try {
        const value = detach.accept(run);
        if (value !== undefined) {
          imageBytes = undefined;
          handoff.resolve(value);
          return;
        }
      } catch (error) {
        detached = false;
        run.stop();
        handoff.reject(error);
        return;
      }
      detached = false;
      if (signal?.aborted) {
        onAbort();
      }
    }
    if (detach?.waitMs === 0) {
      attempt();
    } else if (detach) {
      cancelWait = clock.after(
        Math.max(0, launch + detach.waitMs - clock.now()),
        attempt
      );
    }
    try {
      const result = await Promise.race([
        terminal.promise.then(() => ({ kind: "settled" as const })),
        handoff.promise.then((value) => ({ kind: "detached" as const, value })),
      ]);
      if (detached) {
        return result.kind === "detached"
          ? result
          : { kind: "detached", value: await handoff.promise };
      }
    } finally {
      cancelWait?.();
      stopLive?.();
      signal?.removeEventListener("abort", onAbort);
    }
    return { kind: "settled", result: await settled };
  }

  async function settle(): Promise<BashCommandResult> {
    let reason: End;
    let keepStdout: boolean;
    let keepStderr: boolean;
    try {
      reason = await terminal.promise;
      if (
        reason !== "exited" ||
        (detached && (scope || groupExists(proc.pid)))
      ) {
        await terminate(proc, scope);
      }
    } finally {
      cancelTimeout();
      cancelRefresh();
      activeGroups.delete(proc);
      const drains = Promise.all([stdoutDrain.close(), stderrDrain.close()]);
      const grace = Promise.withResolvers<void>();
      const cancel = clock.after(DRAIN_GRACE_MS, grace.resolve);
      try {
        await Promise.race([drains, grace.promise]);
      } finally {
        cancel();
        keepStdout = stdoutDrain.stop();
        keepStderr = stderrDrain.stop();
      }
    }
    const exitCode = proc.exitCode ?? null;
    const signal = (proc.signalCode ?? null) as NodeJS.Signals | null;
    const timedOut = reason === "timeout";
    const aborted = reason === "aborted";
    const sniffed =
      !detached && stdoutDrain.eof ? sniffStdoutImage(stdoutCap) : null;
    const stdoutPreview = stdoutCap.snapshot(sniffed !== null);
    const candidate = imageBytes?.subarray(0, stdoutPreview.totalBytes);
    imageBytes = undefined;
    const stdoutImage =
      sniffed && candidate && !isErrorResult({ exitCode, timedOut, aborted })
        ? await normaliseStdoutImage(candidate)
        : null;
    const [stdout, stderr] = await Promise.all([
      finishStream(stdoutPreview, stdoutSpool, detached || keepStdout),
      finishStream(stderrCap.snapshot(), stderrSpool, detached || keepStderr),
    ]);
    return {
      exitCode,
      signal,
      stdout,
      stderr,
      stdoutSniffed: sniffed,
      stdoutImage,
      timedOut,
      aborted,
      memoryLimitHit:
        signal === "SIGKILL" && reason === "exited"
          ? (scope?.limitBytes ?? null)
          : null,
      durationMs: Date.now() - startedAt,
    };
  }

  // The foreground handoff can fail before it awaits settlement.
  void settled.catch(() => {});
  return { foreground };
}

export async function runBashCommand(
  command: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  cwd: string,
  onLive?: (details: BashLiveDetails) => void
): Promise<BashCommandResult> {
  const run = await startBashCommand(command, timeoutMs, cwd, signal);
  const result = await run.foreground<never>(signal, onLive);
  if (result.kind !== "settled") {
    throw new Error("A foreground-only command detached.");
  }
  return result.result;
}
