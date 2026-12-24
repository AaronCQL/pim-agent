import type {
  AgentSession,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { expect, jest, test } from "bun:test";

import type { JobMessage } from "../../jobs/JobMessage";
import { Jobs } from "../../jobs/Jobs";
import type { JobWorker } from "../../jobs/JobWorker";
import { until } from "../../shared/fixtures/wait";
import { BashJob } from "../bash/BashJob";
import type { RunningBash } from "../bash/run";
import { type BashCommandResult, LONG_RUN_MS } from "../bash/schema";
import { ChildJobs } from "./ChildJobs";

const CHILD = "child-session";

/** A bash job that ends when told to, with `output` as its result. */
function spawnJob(jobs: Jobs, callId: string): (output: string) => void {
  const done = Promise.withResolvers<string>();
  const worker: JobWorker<string> = {
    kind: "bash",
    title: "make",
    settled: done.promise,
    stop: () => done.reject(new Error("stopped")),
    detail: () => "",
    result: (job, { outcome }) => ({
      customType: "bash_result",
      content: outcome.ok ? outcome.result : "failed",
      display: true,
      details: { ...job, command: "make", state: "done" },
    }),
  };
  jobs.spawn(CHILD, { callId, lastHandle: 0, start: () => worker });
  return done.resolve;
}

/** The child's side: appends what it is sent, and holds each turn it starts until `endTurn`. */
class Child {
  public readonly sessionId = CHILD;
  public isStreaming = false;
  public readonly entries: SessionEntry[] = [];
  public readonly turns: string[] = [];
  private turn: PromiseWithResolvers<void> | undefined;
  public readonly sessionManager = {
    getBranch: () => this.entries,
    getEntries: () => this.entries,
  };

  public async sendCustomMessage(
    message: JobMessage,
    options: { readonly triggerTurn?: boolean }
  ): Promise<void> {
    this.entries.push({
      ...message,
      type: "custom_message",
      id: `entry-${this.entries.length}`,
      parentId: null,
      timestamp: "",
    } as SessionEntry);
    if (options.triggerTurn === true) {
      await this.run(`result ${String(message.content)}`);
    }
  }

  public async sendUserMessage(text: string): Promise<void> {
    await this.run(`steer ${text}`);
  }

  public endTurn(): void {
    this.isStreaming = false;
    this.turn?.resolve();
  }

  private async run(what: string): Promise<void> {
    this.turns.push(what);
    this.isStreaming = true;
    this.turn = Promise.withResolvers<void>();
    await this.turn.promise;
  }
}

function setUp(): { jobs: Jobs; child: Child; childJobs: ChildJobs } {
  const jobs = new Jobs();
  const child = new Child();
  return {
    jobs,
    child,
    childJobs: new ChildJobs(jobs, child as unknown as AgentSession),
  };
}

test("a child with nothing running is settled at once", async () => {
  const { childJobs } = setUp();
  expect(await childJobs.settle(new AbortController().signal)).toBe(false);
});

test("waits for a running job, wakes the child with its result, and settles after that turn", async () => {
  const { jobs, child, childJobs } = setUp();
  const finish = spawnJob(jobs, "build");
  let settled = false;
  const settling = childJobs
    .settle(new AbortController().signal)
    .then((waited) => {
      settled = true;
      return waited;
    });

  finish("built");
  await until(() => child.turns.length === 1, "the wake turn");
  expect(child.turns).toEqual(["result built"]);
  expect(settled).toBe(false);

  child.endTurn();
  expect(await settling).toBe(true);
  expect(jobs.hasPending(CHILD)).toBe(false);
});

test("a job the wake turn starts keeps the run going", async () => {
  const { jobs, child, childJobs } = setUp();
  const first = spawnJob(jobs, "build");
  let settled = false;
  const settling = childJobs.settle(new AbortController().signal).then(() => {
    settled = true;
  });

  first("built");
  await until(() => child.turns.length === 1, "the first wake");
  const second = spawnJob(jobs, "test");
  child.endTurn();
  await until(() => !jobs.hasPending(CHILD), "the first result landed");
  expect(settled).toBe(false);

  second("passed");
  await until(() => child.turns.length === 2, "the second wake");
  child.endTurn();
  await settling;
  expect(settled).toBe(true);
});

test("a steer while the child waits starts a turn; outside a wait it joins the run", async () => {
  const { jobs, child, childJobs } = setUp();
  expect(childJobs.steer("too early")).toBe(false);
  const finish = spawnJob(jobs, "build");
  const settling = childJobs.settle(new AbortController().signal);

  expect(childJobs.steer("check the logs too")).toBe(true);
  expect(child.turns).toEqual(["steer check the logs too"]);
  expect(childJobs.steer("mid-turn")).toBe(false);
  child.endTurn();

  finish("built");
  await until(() => child.turns.length === 2, "the wake turn");
  child.endTurn();
  expect(await settling).toBe(true);
});

test("close stops what is still running and drops its result", async () => {
  const { jobs, child, childJobs } = setUp();
  spawnJob(jobs, "serve");
  const stop = new AbortController();
  const settling = childJobs.settle(stop.signal);

  stop.abort();
  expect(await settling).toBe(true);
  await childJobs.close();

  expect(jobs.hasRunning(CHILD)).toBe(false);
  expect(jobs.hasPending(CHILD)).toBe(false);
  expect(child.turns).toEqual([]);
});

const STREAM = {
  text: "",
  totalBytes: 0,
  truncated: false,
  path: null,
  nextStart: null,
};

/** A real bash worker over a command that ends when told to, or when stopped. */
function spawnBash(jobs: Jobs): () => void {
  const done = Promise.withResolvers<BashCommandResult>();
  const end = (aborted: boolean) => () => {
    done.resolve({
      exitCode: aborted ? null : 0,
      signal: null,
      stdout: STREAM,
      stderr: STREAM,
      stdoutSniffed: null,
      stdoutImage: null,
      timedOut: false,
      aborted,
      memoryLimitHit: null,
      durationMs: 1,
    });
  };
  const run: RunningBash = {
    pgid: 4321,
    startedAt: Date.now(),
    stdoutPath: null,
    stderrPath: null,
    preview: () => ["compiling"],
    settled: done.promise,
    stop: end(true),
  };
  jobs.spawn(CHILD, {
    callId: "build",
    lastHandle: 0,
    start: (_onChange, send) => BashJob.of("make", run, 60_000, send),
  });
  return end(false);
}

function customTypes(child: Child): readonly string[] {
  return child.entries.flatMap((entry) =>
    entry.type === "custom_message" ? [entry.customType] : []
  );
}

test("a long-running command wakes the child once, and its result still arrives", async () => {
  const { jobs, child, childJobs } = setUp();
  jest.useFakeTimers();
  let finish: () => void;
  let settling: Promise<boolean>;
  try {
    finish = spawnBash(jobs);
    settling = childJobs.settle(new AbortController().signal);
    jest.advanceTimersByTime(LONG_RUN_MS - 1);
    expect(child.turns).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(child.turns).toHaveLength(1);
    expect(child.turns[0]).toContain("bash job B1 still running");
    expect(child.turns[0]).toContain("compiling");
    expect(child.turns[0]).toContain("kill -- -4321");
    child.endTurn();
    jest.advanceTimersByTime(4 * LONG_RUN_MS);
  } finally {
    jest.useRealTimers();
  }
  await until(() => !jobs.hasPending(CHILD), "the notice to land");
  expect(child.turns).toHaveLength(1);
  expect(jobs.hasRunning(CHILD)).toBe(true);

  finish();
  await until(() => child.turns.length === 2, "the result's turn");
  child.endTurn();
  expect(await settling).toBe(true);
  expect(customTypes(child)).toEqual(["bash_notice", "bash_result"]);
});

test("a command that ends in time sends only its result", async () => {
  const { jobs, child, childJobs } = setUp();
  jest.useFakeTimers();
  try {
    const finish = spawnBash(jobs);
    const settling = childJobs.settle(new AbortController().signal);
    jest.advanceTimersByTime(LONG_RUN_MS - 1);
    finish();
    while (child.turns.length === 0) {
      await Promise.resolve();
    }
    jest.advanceTimersByTime(LONG_RUN_MS);
    child.endTurn();
    await settling;
  } finally {
    jest.useRealTimers();
  }
  expect(customTypes(child)).toEqual(["bash_result"]);
});

test("a notice a busy child has not read is withdrawn when the command ends", async () => {
  const { jobs, child } = setUp();
  child.isStreaming = true;
  jest.useFakeTimers();
  let finish: () => void;
  try {
    finish = spawnBash(jobs);
    jest.advanceTimersByTime(LONG_RUN_MS);
  } finally {
    jest.useRealTimers();
  }
  const held = () =>
    jobs.due(CHILD, () => "due").map(({ message }) => message.customType);
  await until(() => held().length === 1, "the held notice");
  expect(held()).toEqual(["bash_notice"]);

  finish();
  await until(() => !jobs.hasRunning(CHILD), "the job to end");
  await until(() => held().length === 1, "the held result");
  expect(held()).toEqual(["bash_result"]);
});

test("closing the child cancels the notice", async () => {
  const { jobs, child, childJobs } = setUp();
  jest.useFakeTimers();
  try {
    spawnBash(jobs);
    await childJobs.close();
    jest.advanceTimersByTime(LONG_RUN_MS);
  } finally {
    jest.useRealTimers();
  }
  expect(child.turns).toEqual([]);
  expect(jobs.hasPending(CHILD)).toBe(false);
});
