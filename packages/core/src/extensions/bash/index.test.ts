import { describe, expect, jest, spyOn, test } from "bun:test";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Jobs } from "../../jobs/Jobs";
import { usePimHome } from "../../shared/fixtures/home";
import { PNG_MAGIC, png } from "../../shared/fixtures/images";
import registerBash from "./index";
import { MemoryCap } from "./MemoryCap";
import { runBashCommand } from "./run";
import {
  JOB_TIMEOUT_MS,
  WAIT_MS,
  type BashDetails,
  type BashLiveDetails,
} from "./schema";

const home = usePimHome("pim-bash-index-");

function registeredTool(jobs?: Jobs): ToolDefinition {
  let tool: ToolDefinition | undefined;
  registerBash(
    {
      registerTool(def: ToolDefinition): void {
        tool = def;
      },
    } as unknown as ExtensionAPI,
    jobs
  );

  if (tool === undefined) {
    throw new Error("bash tool was not registered");
  }
  return tool;
}

const visionModel = { id: "anthropic/claude", input: ["text", "image"] };
const textOnlyModel = { id: "openai/o3-mini", input: ["text"] };

function run(
  command: string,
  model: unknown = visionModel
): Promise<AgentToolResult<BashDetails>> {
  return registeredTool().execute("bash-1", { command }, undefined, undefined, {
    cwd: home.path,
    model,
  } as unknown as ExtensionToolContext) as Promise<
    AgentToolResult<BashDetails>
  >;
}

function textOf(result: AgentToolResult<BashDetails>): string[] {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => (block as { text: string }).text);
}

function images(
  result: AgentToolResult<BashDetails>
): { readonly mimeType: string }[] {
  return result.content.filter((block) => block.type === "image") as {
    mimeType: string;
  }[];
}

async function fileOf(name: string, bytes: Uint8Array): Promise<string> {
  const path = join(home.path, name);
  await writeFile(path, bytes);
  return path;
}

test("emits bounded snapshots while running and stops at exit before the pipes close", async () => {
  const nextTurn = setImmediate;
  const flushIO = () => new Promise<void>((resolve) => nextTurn(resolve));
  jest.useFakeTimers();
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const advance = (ms: number) => {
    now += ms;
    jest.advanceTimersByTime(ms);
  };
  const stdout = new TransformStream<Uint8Array>();
  const writer = stdout.writable.getWriter();
  const exited = Promise.withResolvers<number>();
  const proc = {
    stdout: stdout.readable,
    exitCode: 0,
    exited: exited.promise,
  } as unknown as ReturnType<typeof Bun.spawn>;
  const scope = spyOn(MemoryCap, "scope").mockResolvedValue(null);
  const spawn = spyOn(Bun, "spawn").mockReturnValue(proc);
  try {
    const updates: AgentToolResult<BashLiveDetails>[] = [];
    const final = registeredTool().execute(
      "bash-1",
      { command: "fake" },
      undefined,
      (partial) => updates.push(partial as AgentToolResult<BashLiveDetails>),
      { cwd: home.path } as ExtensionToolContext
    );
    await writer.write(Buffer.from("1\n2\n3\n"));
    await writer.write(Buffer.from("4\n5\n6\n"));
    advance(499);
    expect(updates).toEqual([]);
    advance(1);
    expect(updates).toEqual([
      {
        content: [],
        details: { live: { elapsedMs: 500, lines: ["2", "3", "4", "5", "6"] } },
      },
    ]);
    await writer.write(Buffer.from("7\n"));
    advance(499);
    expect(updates).toHaveLength(1);
    advance(1);
    expect(updates[1]?.details.live).toEqual({
      elapsedMs: 1000,
      lines: ["3", "4", "5", "6", "7"],
    });
    advance(4500);
    expect(updates).toHaveLength(2);
    advance(500);
    expect(updates[2]?.details.live).toEqual({
      elapsedMs: 6000,
      lines: ["3", "4", "5", "6", "7"],
    });

    exited.resolve(0);
    await flushIO();
    await writer.write(Buffer.from("8\n"));
    advance(500);
    expect(updates).toHaveLength(3);
    await writer.close();
    expect(await final).toEqual({
      content: [
        { type: "text", text: "Exit code: 0\nstdout:\n1\n2\n3\n4\n5\n6\n7\n8" },
      ],
      details: expect.not.objectContaining({ live: expect.anything() }),
    });
  } finally {
    spawn.mockRestore();
    scope.mockRestore();
    clock.mockRestore();
    jest.useRealTimers();
  }
});

test("a throwing live update warns once and does not change the final result", async () => {
  jest.useFakeTimers();
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const stdout = new TransformStream<Uint8Array>();
  const writer = stdout.writable.getWriter();
  const exited = Promise.withResolvers<number>();
  const scope = spyOn(MemoryCap, "scope").mockResolvedValue(null);
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    stdout: stdout.readable,
    exitCode: 0,
    exited: exited.promise,
  } as unknown as ReturnType<typeof Bun.spawn>);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const failure = new Error("renderer failed");
  const onUpdate = jest.fn(() => {
    throw failure;
  });
  try {
    const final = registeredTool().execute(
      "bash-1",
      { command: "fake" },
      undefined,
      onUpdate,
      { cwd: home.path } as ExtensionToolContext
    );
    await writer.write(Buffer.from("hello\n"));
    now = 500;
    jest.advanceTimersByTime(500);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.any(String), failure);

    now += 5000;
    jest.advanceTimersByTime(5000);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    await writer.close();
    exited.resolve(0);
    expect(await final).toMatchObject({
      content: [{ type: "text", text: "Exit code: 0\nstdout:\nhello" }],
      details: { exitCode: 0 },
    });
  } finally {
    warn.mockRestore();
    spawn.mockRestore();
    scope.mockRestore();
    clock.mockRestore();
    jest.useRealTimers();
  }
});

test.each(["timeout", "abort", "rejection"])(
  "stops live ticks on %s",
  async (end) => {
    jest.useFakeTimers();
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const advance = (ms: number) => {
      now += ms;
      jest.advanceTimersByTime(ms);
    };
    const stdout = new TransformStream<Uint8Array>();
    const writer = stdout.writable.getWriter();
    const exited = Promise.withResolvers<number>();
    const controller = new AbortController();
    const proc = {
      stdout: stdout.readable,
      pid: 12345,
      exitCode: null,
      signalCode: null,
      exited: exited.promise,
    } as unknown as ReturnType<typeof Bun.spawn>;
    const scope = spyOn(MemoryCap, "scope").mockResolvedValue(null);
    const spawn = spyOn(Bun, "spawn").mockReturnValue(proc);
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw new Error("no process group");
    });
    try {
      const updates: BashLiveDetails[] = [];
      const final = runBashCommand(
        "fake",
        end === "timeout" ? 500 : 60_000,
        controller.signal,
        home.path,
        (details) => updates.push(details)
      );
      await writer.write(Buffer.from("hello\n"));
      if (end === "rejection") {
        const failure = new Error("exit failed");
        const settled = final.catch((error: unknown) => error);
        exited.reject(failure);
        expect(await settled).toBe(failure);
      } else {
        advance(499);
        if (end === "abort") {
          controller.abort();
        }
        advance(1);
        expect(updates).toHaveLength(0);
        await writer.write(Buffer.from("late\n"));
        advance(500);
        await writer.close();
        exited.resolve(0);
        expect(await final).toMatchObject({
          timedOut: end === "timeout",
          aborted: end === "abort",
          stdout: { text: "hello\nlate\n" },
        });
      }
      advance(1000);
      expect(updates).toHaveLength(0);
    } finally {
      kill.mockRestore();
      spawn.mockRestore();
      scope.mockRestore();
      clock.mockRestore();
      jest.useRealTimers();
    }
  }
);

test("exit wins when abort follows in a microtask, without signalling the group", async () => {
  const stdout = new TransformStream<Uint8Array>();
  const writer = stdout.writable.getWriter();
  const exited = Promise.withResolvers<number>();
  const controller = new AbortController();
  const scope = spyOn(MemoryCap, "scope").mockResolvedValue(null);
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    pid: 12345,
    stdout: stdout.readable,
    exitCode: 0,
    exited: exited.promise,
  } as unknown as ReturnType<typeof Bun.spawn>);
  const kill = spyOn(process, "kill").mockReturnValue(true);
  try {
    const final = runBashCommand(
      "fake",
      60_000,
      controller.signal,
      home.path,
      () => {}
    );
    await writer.write(Buffer.from("hello\n"));
    exited.resolve(0);
    queueMicrotask(() => controller.abort());
    await writer.close();
    expect(await final).toMatchObject({ exitCode: 0, aborted: false });
    expect(kill).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
    spawn.mockRestore();
    scope.mockRestore();
  }
});

test.each([
  { name: "PNG", prefix: Buffer.from(PNG_MAGIC), sniffed: "image/png" },
  { name: "JPEG", prefix: Buffer.of(0xff, 0xd8, 0xff), sniffed: "image/jpeg" },
  { name: "GIF", prefix: Buffer.from("GIF89a"), sniffed: "image/gif" },
  {
    name: "WebP",
    prefix: Buffer.from("RIFF\x24\x00\x00\x00WEBP"),
    sniffed: "image/webp",
  },
  { name: "GIT", prefix: Buffer.from("GIT\n"), sniffed: null },
])(
  "filters live stdout by magic bytes at each tick: $name",
  async ({ prefix, sniffed }) => {
    jest.useFakeTimers();
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const stdout = new TransformStream<Uint8Array>();
    const stderr = new TransformStream<Uint8Array>();
    const out = stdout.writable.getWriter();
    const err = stderr.writable.getWriter();
    const exited = Promise.withResolvers<number>();
    const scope = spyOn(MemoryCap, "scope").mockResolvedValue(null);
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      stdout: stdout.readable,
      stderr: stderr.readable,
      exitCode: 1,
      exited: exited.promise,
    } as unknown as ReturnType<typeof Bun.spawn>);
    try {
      const updates: BashLiveDetails[] = [];
      const final = runBashCommand(
        "fake",
        60_000,
        undefined,
        home.path,
        (details) => updates.push(details)
      );
      await out.write(prefix.subarray(0, 2));
      now = 500;
      jest.advanceTimersByTime(500);
      expect(updates).toEqual([]);

      await out.write(prefix.subarray(2));
      await err.write(Buffer.from("err\n"));
      now = 1000;
      jest.advanceTimersByTime(500);
      expect(updates[0]?.live.lines).toEqual(
        sniffed ? ["err"] : ["GIT", "err"]
      );

      if (sniffed) {
        await out.write(Buffer.from("\nstill hidden\n"));
        await err.write(Buffer.from("done\n"));
        now = 1500;
        jest.advanceTimersByTime(500);
        expect(updates[1]?.live.lines).toEqual(["err", "done"]);
      }
      await Promise.all([out.close(), err.close()]);
      exited.resolve(1);
      expect(await final).toMatchObject({ stdoutSniffed: sniffed });
    } finally {
      spawn.mockRestore();
      scope.mockRestore();
      clock.mockRestore();
      jest.useRealTimers();
    }
  }
);

describe("bash tool on text", () => {
  test("plain output", async () => {
    const result = await run("echo hi");

    expect(result.content).toEqual([
      { type: "text", text: "Exit code: 0\nstdout:\nhi" },
    ]);
    expect(result.details).toEqual({
      exitCode: 0,
      signal: null,
      durationMs: expect.any(Number),
      timedOut: false,
      aborted: false,
      stdout: { totalBytes: 3, truncated: false, path: null },
      stderr: { totalBytes: 0, truncated: false, path: null },
    });
  });

  test("binary that is not one of the four formats stays text", async () => {
    const path = await fileOf(
      "archive.zip",
      Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5, 6, 7, 8])
    );

    const result = await run(`cat ${path}`);

    expect(images(result)).toEqual([]);
    expect(textOf(result)[0]).toContain("stdout:");
    expect(result.details?.image).toBeUndefined();
  });
});

describe("bash tool on stdout that is a picture", () => {
  test("returns the picture behind a placeholder, exit code intact", async () => {
    const path = await fileOf("shot.png", png(40, 30));

    const result = await run(`cat ${path}`);

    expect(textOf(result)[0]).toBe("Exit code: 0");
    expect(textOf(result)[1]).toMatch(
      /^\[bash tool: stdout is a 40x30 png \([\d.]+ (?:bytes|KB)\), shown as an image\.\]$/
    );
    expect(images(result)).toEqual([
      expect.objectContaining({ mimeType: "image/png" }),
    ]);
    expect(result.details?.image).toEqual({
      sha256: expect.any(String),
      mimeType: "image/png",
      width: 40,
      height: 30,
      bytes: expect.any(Number),
      resized: false,
      frames: 1,
    });
  });

  test("stderr and duration are still reported beside it", async () => {
    const path = await fileOf("noisy.png", png(8, 8));

    const result = await run(`cat ${path}; echo oops >&2`);

    expect(textOf(result)[0]).toBe("Exit code: 0\nstderr:\noops");
    expect(images(result)).toHaveLength(1);
  });

  test("a picture on stderr is a broken program, not a picture", async () => {
    const path = await fileOf("wrong-stream.png", png(8, 8));

    const result = await run(`cat ${path} >&2`);

    expect(images(result)).toEqual([]);
    expect(textOf(result)[0]).toContain("stderr:");
  });

  test("a model without vision is told, and the command still succeeds", async () => {
    const path = await fileOf("unseen.png", png(40, 30));

    const result = await run(`cat ${path}`, textOnlyModel);

    expect(images(result)).toEqual([]);
    expect(textOf(result)[1]).toMatch(
      /^\[bash tool: stdout is a 40x30 png \([\d.]+ (?:bytes|KB)\); the current model has no vision input\.\]$/
    );
    expect(result.details?.image?.width).toBe(40);
  });

  test("bytes that only claim to be a picture are reported as undecodable", async () => {
    const path = await fileOf(
      "liar.png",
      Uint8Array.from([...PNG_MAGIC, 9, 9, 9, 9])
    );

    const result = await run(`cat ${path}`);

    expect(images(result)).toEqual([]);
    expect(textOf(result)[0]).toContain(
      "[bash tool: stdout is 12 bytes of png data that could not be decoded as an image.]"
    );
    expect(result.details?.image).toBeUndefined();
  });
});

const SESSION = "bash-parent";

function jobsContext(): ExtensionToolContext {
  return {
    cwd: home.path,
    sessionManager: { getSessionId: () => SESSION, getEntries: () => [] },
  } as unknown as ExtensionToolContext;
}

test("background is only in the hosted schema and the timeout matches the timer limit", () => {
  const sync = registeredTool().prepareArguments!;
  const hosted = registeredTool(new Jobs()).prepareArguments!;
  expect(() => sync({ command: "echo hi", background: true })).toThrow(
    "background"
  );
  expect(
    hosted({ command: "echo hi", background: true, timeoutMs: 2 ** 31 - 1 })
  ).toMatchObject({ background: true });
  expect(() => hosted({ command: "echo hi", timeoutMs: 2 ** 31 })).toThrow(
    "timeoutMs"
  );
});

test.each([
  {
    label: "hosted default",
    command: "printf hi",
    host: true,
    wait: WAIT_MS,
    deadline: JOB_TIMEOUT_MS,
  },
  {
    label: "unhosted default",
    command: "printf hi",
    host: false,
    wait: WAIT_MS,
    deadline: WAIT_MS,
  },
  {
    label: "sleep default",
    command: "  sleep 60; echo hi",
    host: true,
    wait: WAIT_MS,
    deadline: WAIT_MS,
  },
  {
    label: "sleep not promoted",
    command: "sleep 60; echo hi",
    host: true,
    wait: WAIT_MS,
    deadline: WAIT_MS + 500,
    explicitTimeout: true,
  },
  {
    label: "explicit sleep detach",
    command: "sleep 60",
    host: true,
    wait: 0,
    deadline: WAIT_MS,
    background: true,
  },
])(
  "$label has the expected wait and kill deadline",
  async ({ command, host, wait, deadline, explicitTimeout, background }) => {
    const nextTurn = setImmediate;
    jest.useFakeTimers();
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const jobs = host ? new Jobs() : undefined;
    const exited = Promise.withResolvers<number>();
    const spawned = Promise.withResolvers<void>();
    const proc = {
      pid: 12345,
      exited: exited.promise,
      exitCode: null,
      signalCode: null as string | null,
    };
    const scope = spyOn(MemoryCap, "scope").mockResolvedValue(null);
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      spawned.resolve();
      return proc as unknown as ReturnType<typeof Bun.spawn>;
    });
    const kill = spyOn(process, "kill").mockImplementation((_pid, sig) => {
      if (sig === 0 && !proc.signalCode) {
        return true;
      }
      if (sig === "SIGTERM" && !proc.signalCode) {
        proc.signalCode = sig;
        exited.resolve(143);
        return true;
      }
      throw new Error("no process group");
    });
    function advance(to: number): void {
      const elapsed = to - now;
      now = to;
      jest.advanceTimersByTime(elapsed);
    }
    try {
      const tool = registeredTool(jobs);
      const final = tool
        .execute(
          "call",
          {
            command,
            ...(explicitTimeout ? { timeoutMs: deadline } : {}),
            ...(background ? { background } : {}),
          },
          undefined,
          undefined,
          jobsContext()
        )
        .catch((error: unknown) => error);
      await spawned.promise;
      await new Promise<void>((resolve) => nextTurn(resolve));
      advance(wait);
      if (wait < deadline && !explicitTimeout) {
        expect(await final).toMatchObject({
          details: { action: "spawn", handle: "B1" },
        });
        expect(jobs?.count(SESSION, "bash")).toBe(1);
        advance(deadline);
        await new Promise<void>((resolve) => nextTurn(resolve));
        await jobs!.stopEverything();
        expect(
          jobs!.due(SESSION, () => "due")[0]?.message.details
        ).toMatchObject({ state: "timed out", output: expect.any(String) });
      } else {
        expect(jobs?.count(SESSION, "bash") ?? 0).toBe(0);
        advance(deadline);
        expect(await final).toBeInstanceOf(Error);
        expect(String(await final)).toContain(
          `Timed out after ${deadline} ms.`
        );
      }
    } finally {
      kill.mockRestore();
      spawn.mockRestore();
      scope.mockRestore();
      clock.mockRestore();
      jest.useRealTimers();
    }
  }
);

test("a ninth bash call stays in the foreground even when asked to detach", async () => {
  const jobs = new Jobs();
  try {
    for (let i = 0; i < 8; i++) {
      const done = Promise.withResolvers<void>();
      jobs.spawn(SESSION, {
        callId: `existing-${i}`,
        lastHandle: i,
        start: () => ({
          kind: "bash",
          title: "held",
          settled: done.promise,
          stop: () => done.resolve(),
          detail: () => "",
          result: (details) => ({
            customType: "bash_result",
            content: "done",
            display: true,
            details,
          }),
        }),
      });
    }
    const tool = registeredTool(jobs);
    const result = await tool.execute(
      "ninth",
      { command: "echo foreground", background: true },
      undefined,
      undefined,
      jobsContext()
    );
    expect(result.content).toEqual([
      { type: "text", text: "Exit code: 0\nstdout:\nforeground" },
    ]);
    expect(jobs.count(SESSION, "bash")).toBe(8);
  } finally {
    await jobs.stopEverything();
  }
});
