import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmod,
  type FileHandle,
  mkdtemp,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { png, PNG_MAGIC } from "../../shared/fixtures/images";
import { runScript } from "../../shared/fixtures/script";
import { until } from "../../shared/fixtures/wait";
import { Images } from "../../shared/Images";
import { SpillCache } from "../../shared/SpillCache";
import { BashJob } from "./BashJob";
import { StreamCapture } from "./capture";
import { MEMORY_LIMIT_VAR, MemoryCap } from "./MemoryCap";
import { formatResult } from "./format";
import { runBashCommand, sniffStdoutImage, startBashCommand } from "./run";
import { StreamSpool } from "./StreamSpool";
import {
  DRAIN_GRACE_MS,
  KILL_GRACE_MS,
  STREAM_HEAD_BYTES,
  STREAM_TAIL_BYTES,
} from "./schema";

let previousPimHomeDir: string | undefined;
let testPimHomeDir: string | undefined;

beforeAll(async () => {
  previousPimHomeDir = process.env.PIM_HOME_DIR;
  testPimHomeDir = await mkdtemp(join(tmpdir(), "pim-bash-home-"));
  process.env.PIM_HOME_DIR = testPimHomeDir;
});

afterAll(async () => {
  if (previousPimHomeDir === undefined) {
    delete process.env.PIM_HOME_DIR;
  } else {
    process.env.PIM_HOME_DIR = previousPimHomeDir;
  }
  if (testPimHomeDir) {
    await rm(testPimHomeDir, { recursive: true, force: true });
  }
});

const capped = (await MemoryCap.scope()) !== null;

async function withMemoryLimit<T>(
  limit: string,
  run: () => Promise<T>
): Promise<T> {
  const previous = process.env[MEMORY_LIMIT_VAR];
  process.env[MEMORY_LIMIT_VAR] = limit;
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      delete process.env[MEMORY_LIMIT_VAR];
    } else {
      process.env[MEMORY_LIMIT_VAR] = previous;
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await Bun.file(path).exists()) {
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function waitForNoProcess(
  marker: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const probe = Bun.spawnSync({ cmd: ["pgrep", "-f", marker] });
    if (probe.exitCode !== 0) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Process still running for marker ${marker}`);
    }
    await Bun.sleep(25);
  }
}

describe("runBashCommand (integration)", () => {
  test("captures stdout from a successful command", async () => {
    const r = await runBashCommand(
      "echo hello",
      5000,
      undefined,
      process.cwd()
    );
    expect(r.exitCode).toBe(0);
    expect(r.aborted).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.text.trim()).toBe("hello");
    expect(r.stderr.totalBytes).toBe(0);
  });

  test("captures stderr and non-zero exit", async () => {
    const r = await runBashCommand(
      "echo oops 1>&2; exit 3",
      5000,
      undefined,
      process.cwd()
    );
    expect(r.exitCode).toBe(3);
    expect(r.stderr.text.trim()).toBe("oops");
  });

  test("respects cwd", async () => {
    const r = await runBashCommand("pwd", 5000, undefined, "/tmp");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.text.trim()).toBe("/tmp");
  });

  test("a command that kills its own target leaves the shell alive", async () => {
    const marker = `pim-test-pkill-${Date.now()}`;
    const victim = `bash -c ${shellQuote(`exec -a ${marker} sleep 60`)}`;
    const r = await runBashCommand(
      `${victim} & until pgrep -f ${marker} > /dev/null; do sleep 0.01; done; pkill -f ${marker}; echo survived`,
      5000,
      undefined,
      process.cwd()
    );
    expect(r.signal).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.stdout.text.trim()).toBe("survived");
    await waitForNoProcess(marker, KILL_GRACE_MS + 500);
  });

  test("the command never reaches a child's environment", async () => {
    const r = await runBashCommand(
      "env | grep PIM_BASH_COMMAND || echo clean",
      5000,
      undefined,
      process.cwd()
    );
    expect(r.exitCode).toBe(0);
    expect(r.stdout.text.trim()).toBe("clean");
  });

  test("a credential prompt fails at once, even when the login profile names an askpass program", async () => {
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response("", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="test"' },
        }),
    });
    const dir = await mkdtemp(join(tmpdir(), "pim-askpass-"));
    const askpass = join(dir, "askpass");
    const asked = join(dir, "asked");
    await writeFile(askpass, `#!/bin/sh\ntouch ${shellQuote(asked)}\necho x\n`);
    await chmod(askpass, 0o755);
    try {
      const r = await runBashCommand(
        [
          'echo "$GIT_TERMINAL_PROMPT|$GIT_ASKPASS|$SSH_ASKPASS_REQUIRE"',
          `export SSH_ASKPASS=${shellQuote(askpass)} DISPLAY=:0`,
          "export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1",
          `git ls-remote http://127.0.0.1:${server.port}/x.git`,
        ].join("\n"),
        15_000,
        undefined,
        dir
      );
      expect(r.stdout.text).toBe("0||never\n");
      expect(r.stderr.text).toContain("terminal prompts disabled");
      expect(r.exitCode).toBe(128);
      expect(await Bun.file(asked).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("dollar signs reach bash untouched", async () => {
    const r = await runBashCommand(
      "printf '%s' '$$ $HOME'",
      5000,
      undefined,
      process.cwd()
    );
    expect(r.stdout.text).toBe("$$ $HOME");
  });

  test.skipIf(!capped)(
    "a command over the memory limit is killed and says so",
    async () => {
      const r = await withMemoryLimit("128M", () =>
        runBashCommand(
          `${shellQuote(process.execPath)} -e 'Buffer.alloc(512 * 2 ** 20, 1)'; echo survived`,
          10_000,
          undefined,
          process.cwd()
        )
      );
      expect({
        memoryLimitHit: r.memoryLimitHit,
        signal: r.signal,
        stdout: r.stdout.text,
        stderr: r.stderr.text,
      }).toEqual({
        memoryLimitHit: 128 * 1024 ** 2,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
      });
    }
  );

  test("a command under the memory limit is not blamed on it", async () => {
    const r = await withMemoryLimit("128M", () =>
      runBashCommand("exit 3", 5000, undefined, process.cwd())
    );
    expect(r.exitCode).toBe(3);
    expect(r.memoryLimitHit).toBeNull();
  });

  test("times out and reports timedOut", async () => {
    const r = await runBashCommand("sleep 5", 25, undefined, process.cwd());
    expect(r.timedOut).toBe(true);
    expect(r.exitCode === null || r.exitCode !== 0).toBe(true);
  });

  test("aborts when signal fires", async () => {
    const ctrl = new AbortController();
    const run = await startBashCommand("sleep 5", 5000, process.cwd());
    const promise = run.foreground(ctrl.signal);
    ctrl.abort();
    const r = await promise;
    expect(r.kind === "settled" && r.result.aborted).toBe(true);
  });

  test("returns promptly when a backgrounded child inherits the pipe", async () => {
    const marker = `pim-test-inherited-${Bun.randomUUIDv7()}`;
    try {
      const clock = manualClock();
      const run = await startBashCommand(
        `bash -c ${shellQuote(`exec -a ${marker} sleep 47`)} & disown; echo done`,
        5000,
        process.cwd(),
        undefined,
        clock
      );
      const pending = run.foreground(undefined);
      await until(
        () =>
          clock.hasDelay(DRAIN_GRACE_MS) &&
          Bun.spawnSync(["pgrep", "-f", marker]).exitCode === 0,
        "the inherited pipe and drain grace"
      );
      clock.advance(DRAIN_GRACE_MS);
      const settled = await pending;
      if (settled.kind !== "settled") {
        throw new Error("command detached");
      }
      const r = settled.result;
      expect(r.exitCode).toBe(0);
      expect(r.stdout.text.trim()).toBe("done");
      expect(r.stdout.incomplete).toBe(true);
      expect(Bun.spawnSync(["pgrep", "-f", marker]).exitCode).toBe(0);
    } finally {
      Bun.spawnSync(["pkill", "-f", marker]);
    }
  });

  test("timeout kills the whole process group", async () => {
    const marker = `pim-test-timeout-${Date.now()}`;
    const startedAt = Date.now();
    const r = await runBashCommand(
      `bash -c ${shellQuote(`exec -a ${marker} sleep 60`)}`,
      50,
      undefined,
      process.cwd()
    );
    const elapsed = Date.now() - startedAt;
    expect(r.timedOut).toBe(true);
    expect(r.exitCode === null || r.exitCode !== 0).toBe(true);
    expect(elapsed).toBeLessThan(KILL_GRACE_MS + 2000);
    await waitForNoProcess(marker, KILL_GRACE_MS + 500);
  });

  test("does not crash on timeout while drains still hold readers", async () => {
    // Regression: cancelling a reader still locked by drain() used to reject unhandled.
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      const r = await runBashCommand("sleep 5", 25, undefined, process.cwd());
      expect(r.timedOut).toBe(true);
      await Bun.sleep(25);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("bounded drain returns even when a daemon escapes our process group", async () => {
    const marker = `pim-test-detached-${Date.now()}`;
    const startedAt = Date.now();
    const r = await runBashCommand(
      `setsid bash -c 'sleep 60; echo ${marker}' > /tmp/${marker}.out 2>&1 < /dev/null & disown; echo done`,
      5000,
      undefined,
      process.cwd()
    );
    const elapsed = Date.now() - startedAt;
    expect(r.exitCode).toBe(0);
    expect(r.stdout.text.trim()).toBe("done");
    expect(elapsed).toBeLessThan(DRAIN_GRACE_MS + 2000);
    try {
      Bun.spawnSync({ cmd: ["pkill", "-f", marker] });
      Bun.spawnSync({ cmd: ["rm", "-f", `/tmp/${marker}.out`] });
    } catch {}
  });

  test("a second shutdown signal kills a detached group that ignores TERM", async () => {
    const marker = `pim-test-forced-${Bun.randomUUIDv7()}`;
    const ready = join(testPimHomeDir!, marker);
    await withMemoryLimit("off", async () => {
      const script = runScript(join(import.meta.dir, "fixtures/shutdown.ts"), [
        `trap '' TERM; touch ${shellQuote(ready)}; exec -a ${marker} sleep 60`,
      ]);
      try {
        await waitForFile(ready, 3000);
        process.kill(script.pid, "SIGTERM");
        await script.printed("stopping");
        process.kill(script.pid, "SIGTERM");
        expect(await script.exited).toBe(143);
        await waitForNoProcess(marker, 1000);
      } finally {
        Bun.spawnSync(["pkill", "-KILL", "-f", marker]);
      }
    });
  });

  test("settles at the drain deadline with a write still pending, then closes the spool", async () => {
    const clock = manualClock();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const createSpill = SpillCache.create;
    using _create = spyOn(SpillCache, "create").mockImplementation(
      async (prefix, ext) => {
        const spill = (await createSpill(prefix, ext))!;
        if (ext === "out") {
          const write = spill.file.write.bind(spill.file);
          const close = spill.file.close.bind(spill.file);
          spyOn(spill.file, "write").mockImplementation((async (
            chunk: Uint8Array,
            offset: number,
            length: number
          ) => {
            writing.resolve();
            await release.promise;
            return write(chunk, offset, length);
          }) as typeof spill.file.write);
          spyOn(spill.file, "close").mockImplementation(async () => {
            await close();
            closed.resolve();
          });
        }
        return spill;
      }
    );
    const run = await startBashCommand(
      "echo done",
      5000,
      process.cwd(),
      undefined,
      clock
    );
    const pending = run.foreground(undefined);
    try {
      await writing.promise;
      await until(() => clock.hasDelay(DRAIN_GRACE_MS), "drain grace", 1000);
      clock.advance(DRAIN_GRACE_MS);
      const result = await pending;
      expect(result).toMatchObject({
        kind: "settled",
        result: {
          exitCode: 0,
          stdout: {
            text: "done\n",
            incomplete: true,
            path: expect.any(String),
          },
        },
      });
      if (result.kind === "settled") {
        expect(formatResult(result.result, 5000)).toContain(
          "stdout log incomplete"
        );
      }
    } finally {
      release.resolve();
      await closed.promise;
    }
  });

  test("closes the spool before a stalled retention touch", async () => {
    const clock = manualClock();
    const touching = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let stdout: FileHandle | undefined;
    const create = SpillCache.create;
    using _create = spyOn(SpillCache, "create").mockImplementation(
      async (prefix, ext) => {
        const spill = await create(prefix, ext);
        if (ext === "out") {
          stdout = spill?.file;
        }
        return spill;
      }
    );
    const touch = StreamSpool.prototype.touch;
    using _touch = spyOn(StreamSpool.prototype, "touch").mockImplementation(
      async function (this: StreamSpool) {
        if (this.path?.endsWith(".out")) {
          touching.resolve();
          await release.promise;
        } else {
          await touch.call(this);
        }
      }
    );
    const run = await startBashCommand(
      "echo done",
      5000,
      process.cwd(),
      undefined,
      clock
    );
    const pending = run.foreground(undefined);
    try {
      await touching.promise;
      expect(stdout?.fd).toBe(-1);
      clock.advance(DRAIN_GRACE_MS);
      expect(await pending).toMatchObject({
        kind: "settled",
        result: { stdout: { text: "done\n", path: null } },
      });
    } finally {
      release.resolve();
      await pending;
    }
  });

  test("keeps both logs fresh during a quiet job and expires them after close", async () => {
    const hour = 60 * 60 * 1000;
    const clock = manualClock();
    const run = await startBashCommand(
      "exec sleep 60",
      24 * hour,
      process.cwd(),
      undefined,
      clock
    );
    const detached = await run.foreground(undefined, {
      waitMs: 0,
      accept: (job) => job,
    });
    if (detached.kind !== "detached") {
      throw new Error("job did not detach");
    }
    const { stdoutPath, stderrPath, settled, stop } = detached.value;
    const paths = [stdoutPath!, stderrPath!];
    try {
      const base = Date.now() - 2 * hour;
      const beforeSweep = new Date(base - SpillCache.TTL_MS + 1.5 * hour);
      await Promise.all(
        paths.map((path) => utimes(path, beforeSweep, beforeSweep))
      );
      {
        using _now = spyOn(Date, "now").mockImplementation(
          () => base + clock.now()
        );
        clock.advance(hour);
      }
      await until(
        async () =>
          (await Promise.all(paths.map((path) => stat(path)))).every(
            ({ mtimeMs }) => mtimeMs > beforeSweep.getTime()
          ),
        "both log heartbeats"
      );
      SpillCache.cleanup(SpillCache.dir(), base + 2 * hour);
      expect(
        await Promise.all(paths.map((path) => Bun.file(path).exists()))
      ).toEqual([true, true]);
      stop();
      await settled;
      const closedAt = Math.min(
        ...(await Promise.all(paths.map((path) => stat(path)))).map(
          ({ mtimeMs }) => mtimeMs
        )
      );
      expect(closedAt).toBeGreaterThan(base + hour);
      SpillCache.cleanup(SpillCache.dir(), closedAt + SpillCache.TTL_MS);
      expect(
        await Promise.all(paths.map((path) => Bun.file(path).exists()))
      ).toEqual([true, true]);
      const newest = Math.max(
        ...(await Promise.all(paths.map((path) => stat(path)))).map(
          ({ mtimeMs }) => mtimeMs
        )
      );
      SpillCache.cleanup(SpillCache.dir(), newest + SpillCache.TTL_MS + 1);
      expect(
        await Promise.all(paths.map((path) => Bun.file(path).exists()))
      ).toEqual([false, false]);
    } finally {
      stop();
      await settled;
    }
  });

  test("a log whose presence can't be checked is offered as unavailable, not removed", async () => {
    const release = join(testPimHomeDir!, "release-unchecked-log");
    const bytes = 32 * 1024;
    const command = `head -c ${bytes} /dev/zero | tr '\\0' x; while [[ ! -f ${shellQuote(release)} ]]; do sleep .01; done; echo last`;
    const run = await startBashCommand(command, 30_000, process.cwd());
    const detached = await run.foreground(undefined, {
      waitMs: 0,
      accept: (job) => job,
    });
    if (detached.kind !== "detached") {
      throw new Error("job did not detach");
    }
    const job = detached.value;
    const stdoutPath = job.stdoutPath!;
    const dir = dirname(stdoutPath);
    try {
      await until(
        async () => (await stat(stdoutPath)).size >= bytes,
        "stdout to reach the spool"
      );
      await chmod(dir, 0o000);
      await Bun.write(release, "go");

      const result = await job.settled;
      expect(result.stdout).toMatchObject({ path: null, lost: "unavailable" });
      const message = BashJob.of(command, job, 30_000, () => () => {}).result(
        { handle: "B1", jobId: "call" },
        { stop: undefined, stillRunning: [], outcome: { ok: true, result } }
      );
      expect(message.content).toMatch(
        /\[bash tool: stdout showing first .*; log unavailable\.\]/u
      );
      expect(message.content).toContain("[bash tool: stderr log unavailable.]");
      expect(message.content).not.toContain("could not be saved");
      expect(message.content).not.toContain(stdoutPath);
    } finally {
      await chmod(dir, 0o700);
      job.stop();
      await job.settled;
    }
  });

  test("reports a swept log with just the captured preview", async () => {
    const release = join(testPimHomeDir!, "release-swept-log");
    const bytes = 32 * 1024;
    const command = `echo first; head -c ${bytes} /dev/zero | tr '\\0' x; while [[ ! -f ${shellQuote(release)} ]]; do sleep .01; done; echo last; echo other >&2`;
    const run = await startBashCommand(command, 30_000, process.cwd());
    const detached = await run.foreground(undefined, {
      waitMs: 0,
      accept: (job) => job,
    });
    if (detached.kind !== "detached") {
      throw new Error("job did not detach");
    }
    const job = detached.value;
    const stdoutPath = job.stdoutPath!;
    try {
      await until(
        async () => (await stat(stdoutPath)).size > bytes,
        "stdout to reach the spool"
      );
      const old = new Date(Date.now() - SpillCache.TTL_MS - 1000);
      await utimes(stdoutPath, old, old);
      SpillCache.cleanup();
      expect(await Bun.file(stdoutPath).exists()).toBe(false);
      await Bun.write(release, "go");

      const result = await job.settled;
      expect(result.stdout).toMatchObject({ truncated: true, path: null });
      expect(result.stderr.path).toBe(job.stderrPath);
      const message = BashJob.of(command, job, 30_000, () => () => {}).result(
        { handle: "B1", jobId: "call" },
        { stop: undefined, stillRunning: [], outcome: { ok: true, result } }
      );
      expect(message.content).toContain("stdout:\nfirst\n");
      expect(message.content).toContain("last\n");
      expect(message.content.length).toBeLessThan(bytes);
      expect(message.content).toContain("log was removed");
      expect(message.content).not.toContain(stdoutPath);
      expect(message.content).toContain(`stderr log: ${job.stderrPath}`);
      expect(message.details).toMatchObject({ stdout: { path: null } });
    } finally {
      job.stop();
      await job.settled;
    }
  });

  test("decodes a foreground PNG even when the cache cannot be written", async () => {
    const cache = SpillCache.dir();
    await rm(cache, { recursive: true, force: true });
    await writeFile(cache, "not a directory");
    try {
      const source = join(testPimHomeDir!, "stdout.png");
      await Bun.write(source, png(2, 3));
      const result = await runBashCommand(
        `cat ${shellQuote(source)}`,
        5000,
        undefined,
        process.cwd()
      );
      expect(result).toMatchObject({
        exitCode: 0,
        stdoutSniffed: "image/png",
        stdoutImage: {
          width: 2,
          height: 3,
          mimeType: "image/png",
        },
      });
      expect(formatResult(result, 5000)).not.toContain("could not be decoded");
    } finally {
      await rm(cache);
    }
  });

  test("caps a spool even when the limit falls inside a chunk", async () => {
    const spill = (await SpillCache.create("bash", "out"))!;
    const spool = new StreamSpool(spill, 5);
    try {
      await spool.write(Buffer.from("abc"));
      expect(spool.incomplete).toBe(false);
      await spool.write(Buffer.from("defg"));
      await spool.write(Buffer.from("hi"));
    } finally {
      await spool.close();
    }
    expect(spool.incomplete).toBe(true);
    expect(await Bun.file(spill.path).text()).toBe("abcde");
  });

  test("keeps only previews when the cache cannot be written", async () => {
    const cache = SpillCache.dir();
    await rm(cache, { recursive: true, force: true });
    await writeFile(cache, "not a directory");
    try {
      const r = await runBashCommand(
        "head -c 1048576 /dev/zero | tr '\\0' X; echo final",
        5000,
        undefined,
        process.cwd()
      );
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toMatchObject({
        totalBytes: 1048582,
        truncated: true,
        path: null,
        incomplete: true,
      });
      expect(r.stdout.text).toHaveLength(
        STREAM_HEAD_BYTES +
          STREAM_TAIL_BYTES +
          "\n... 1032198 bytes truncated ...\n".length
      );
      expect(r.stdout.text.endsWith("final\n")).toBe(true);
    } finally {
      await rm(cache);
    }
  });

  test("spills full stdout to ~/.pim/cache when truncated", async () => {
    const totalBytes = 32 * 1024 * 1024;
    const r = await runBashCommand(
      `head -c ${totalBytes} /dev/zero | tr '\\0' 'A'`,
      5000,
      undefined,
      process.cwd()
    );
    try {
      expect(r.exitCode).toBe(0);
      expect(r.stdout.truncated).toBe(true);
      expect(r.stdout.path).toBeTruthy();
      expect(r.stdout.path!.startsWith(join(SpillCache.dir(), "bash-"))).toBe(
        true
      );
      expect(r.stdout.path!.endsWith(".out")).toBe(true);
      const cacheMode = (await stat(SpillCache.dir())).mode & 0o777;
      const spillMode = (await stat(r.stdout.path!)).mode & 0o777;
      expect(cacheMode).toBe(0o700);
      expect(spillMode).toBe(0o600);
      const file = Bun.file(r.stdout.path!);
      expect(file.size).toBe(totalBytes);
      expect(await file.slice(-8).text()).toBe("AAAAAAAA");
      expect(r.stdout.text.length).toBeLessThan(17_000);
    } finally {
      if (r.stdout.path) {
        try {
          Bun.spawnSync({ cmd: ["rm", "-f", r.stdout.path] });
        } catch {}
      }
    }
  });
});

function captureOf(...chunks: readonly Uint8Array[]): StreamCapture {
  const cap = new StreamCapture();
  for (const chunk of chunks) {
    cap.push(chunk);
  }
  return cap;
}

function pngish(totalBytes: number): Uint8Array {
  const bytes = new Uint8Array(totalBytes).fill(0x41);
  bytes.set(PNG_MAGIC);
  return bytes;
}

describe("sniffStdoutImage", () => {
  test("names the format the leading bytes carry", () => {
    expect(sniffStdoutImage(captureOf(pngish(64)))).toBe("image/png");
  });

  test("stdout shorter than the signature is text", () => {
    expect(
      sniffStdoutImage(captureOf(PNG_MAGIC.subarray(0, Images.SNIFF_BYTES - 1)))
    ).toBeNull();
  });

  test("only the leading bytes decide, never bytes that arrive later", () => {
    const cap = captureOf(new TextEncoder().encode("building...\n"), PNG_MAGIC);
    expect(sniffStdoutImage(cap)).toBeNull();
  });

  test("over the source cap it degrades to text again", () => {
    const cap = captureOf(
      pngish(Images.SNIFF_BYTES),
      new Uint8Array(Images.MAX_SOURCE_BYTES)
    );
    expect(sniffStdoutImage(cap)).toBeNull();
    expect(cap.snapshot().truncated).toBe(true);
  });
});

function manualClock() {
  let time = 0;
  const tasks = new Map<() => void, number>();
  return {
    now: () => time,
    after(ms: number, fn: () => void) {
      tasks.set(fn, time + ms);
      return () => {
        tasks.delete(fn);
      };
    },
    hasDelay(ms: number) {
      return [...tasks.values()].includes(time + ms);
    },
    advance(ms: number) {
      time += ms;
      for (const [fn, at] of [...tasks].sort((a, b) => a[1] - b[1])) {
        if (at <= time && tasks.delete(fn)) {
          fn();
        }
      }
    },
  };
}

test.each(["exit", "deadline", "tie", "abort", "detached"])(
  "atomic handoff: %s",
  async (reason) => {
    const clock = manualClock();
    const ctrl = new AbortController();
    const ready = join(testPimHomeDir!, `ready-${reason}`);
    const run = await startBashCommand(
      reason === "exit"
        ? "echo done"
        : `touch ${shellQuote(ready)}; exec sleep 60`,
      reason === "deadline" ? 10 : reason === "tie" ? 30 : 40,
      process.cwd(),
      ctrl.signal,
      clock
    );
    let accepted = 0;
    const pending = run.foreground(ctrl.signal, {
      waitMs: 30,
      accept(job) {
        accepted++;
        ctrl.abort();
        return job;
      },
    });
    if (reason !== "exit") {
      await waitForFile(ready, 3000);
      if (reason === "abort") {
        ctrl.abort();
      }
      clock.advance(30);
    }
    const result = await pending;
    if (reason === "detached" && result.kind === "detached") {
      expect(accepted).toBe(1);
      clock.advance(10);
      expect(await result.value.settled).toMatchObject({
        timedOut: true,
        aborted: false,
      });
    } else {
      expect(reason).not.toBe("detached");
      expect(accepted).toBe(0);
      expect(result).toMatchObject({
        kind: "settled",
        result: {
          timedOut: reason === "deadline" || reason === "tie",
          aborted: reason === "abort",
        },
      });
    }
  }
);

test.each(["off", ...(capped ? ["128M"] : [])])(
  "detached group survives handoff and is cleaned up when its leader exits (MemoryMax %s)",
  async (limit) => {
    await withMemoryLimit(limit, async () => {
      const marker = `pim-bash-orphan-${Bun.randomUUIDv7()}`;
      const ready = join(testPimHomeDir!, marker);
      const release = join(testPimHomeDir!, `${marker}-release`);
      const run = await startBashCommand(
        `bash -c ${shellQuote(`trap '' TERM; echo ready > ${shellQuote(ready)}; exec -a ${marker} sleep 60`)} & while [[ ! -f ${shellQuote(release)} ]]; do sleep .01; done; echo finished`,
        10_000,
        process.cwd()
      );
      const detached = await run.foreground(undefined, {
        waitMs: 0,
        accept: (job) => job,
      });
      if (detached.kind !== "detached") {
        throw new Error("job did not detach");
      }
      try {
        await waitForFile(ready, 3000);
        const group = Bun.spawnSync([
          "pgrep",
          "-g",
          String(detached.value.pgid),
          "-f",
          marker,
        ]);
        expect(group.exitCode).toBe(0);
        await Bun.write(release, "go");
        const result = await detached.value.settled;
        expect(result.stdout.text.trim()).toBe("finished");
        await waitForNoProcess(marker, 1000);
      } finally {
        detached.value.stop();
        await detached.value.settled;
      }
    });
  },
  10_000
);

test("settling inside registry admission does not undo a successful handoff", async () => {
  const run = await startBashCommand("exec sleep 60", 10_000, process.cwd());
  const result = await run.foreground(undefined, {
    waitMs: 0,
    accept(job) {
      job.stop();
      return job;
    },
  });
  expect(result.kind).toBe("detached");
  if (result.kind === "detached") {
    expect(await result.value.settled).toMatchObject({ aborted: true });
  }
});
