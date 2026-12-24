import { describe, expect, jest, spyOn, test } from "bun:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  AgentToolResult,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname } from "node:path";

import { JobMessage } from "../../jobs/JobMessage";
import { JobSession } from "../../jobs/JobSession";
import { Jobs } from "../../jobs/Jobs";
import { usePimHome } from "../../shared/fixtures/home";
import { until } from "../../shared/fixtures/wait";
import { ParentMessage } from "../../session/ParentMessage";
import { SubagentLogs } from "../../shared/SubagentLogs";
import { Tools } from "../../shared/Tools";
import { BashJob } from "../bash/BashJob";
import { startBashCommand } from "../bash/run";
import { ChildJobs } from "./ChildJobs";
import { assistant, HeldSession } from "./fixtures/session";
import subagent, { type SubagentOptions } from "./index";
import { Notify } from "./Notify";
import { childSession } from "./subagent";
import { SubagentReconcile } from "./SubagentReconcile";
import type { SpawnDetails, SubagentToolDetails } from "./schema";
import type { SubagentNoticeMessage } from "./SubagentNotice";
import type { SubagentResultMessage } from "./SubagentResult";

usePimHome("pim-subagent-ext-");

const PARENT = "parent-1";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

type Entry = Record<string, unknown>;

function load(options: SubagentOptions, contextWindow?: number) {
  let tool: ToolDefinition | undefined;
  const handlers = new Map<string, Handler[]>();
  const pi = {
    registerTool: (def: ToolDefinition) => {
      tool = def;
    },
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getActiveTools: () => ["read", "subagent"],
    getThinkingLevel: () => "low",
  } as unknown as ExtensionAPI;
  if (options.jobs !== undefined) {
    void JobSession.extension(options.jobs, [SubagentReconcile])(pi);
  }
  void subagent(options)(pi);

  const branch: Entry[] = [];
  /** Entries on the session's other branches. */
  const elsewhere: Entry[] = [];
  const ctx = {
    cwd: "/work",
    model: contextWindow === undefined ? undefined : { contextWindow },
    sessionManager: {
      getSessionId: () => PARENT,
      getBranch: () => branch,
      getEntries: () => [...elsewhere, ...branch],
    },
  } as unknown as ExtensionContext;

  const emit = async (
    event: string,
    payload: Record<string, unknown> = {}
  ): Promise<unknown> => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) {
      result = await handler({ type: event, ...payload }, ctx);
    }
    return result;
  };

  /** A turn boundary as pi runs it: the proposal, committed to the branch. */
  const boundary = async (
    event: "turn_end" | "agent_before_settle",
    outcome = "completed"
  ): Promise<BoundaryResult | undefined> => {
    const proposal = (await emit(event, { outcome, entries: [] })) as
      | BoundaryResult
      | undefined;
    branch.push(
      ...((proposal?.entries ?? []) as readonly unknown[] as Entry[])
    );
    return proposal;
  };

  const call = async (
    id: string,
    args: Record<string, unknown>
  ): Promise<AgentToolResult<SubagentToolDetails>> => {
    const prepared = tool!.prepareArguments!(args);
    return (await tool!.execute(
      id,
      prepared as never,
      undefined,
      undefined,
      ctx as never
    )) as AgentToolResult<SubagentToolDetails>;
  };

  return {
    tool: () => tool!,
    ctx,
    handlers,
    emit,
    boundary,
    call,
    branch,
    elsewhere,
  };
}

function answers(
  branch: readonly Entry[],
  jobId: string,
  customType = "subagent_result"
): number {
  return branch.filter(
    (entry) =>
      entry["type"] === "custom_message" &&
      entry["customType"] === customType &&
      (entry["details"] as { readonly jobId?: string }).jobId === jobId
  ).length;
}

function textOf(result: AgentToolResult<unknown>): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

function withJobs({
  busy,
  contextWindow,
}: {
  readonly busy?: () => boolean;
  readonly contextWindow?: number;
} = {}) {
  const jobs = new Jobs({ now: () => 1_000 });
  const sessions: HeldSession[] = [];
  const delivered: { result: SubagentResultMessage; wake: boolean }[] = [];
  const noticed: { notice: SubagentNoticeMessage; wake: boolean }[] = [];
  const loaded = load(
    {
      jobs,
      createSession: async (_parent, spec) => {
        const session = new HeldSession(spec.notify);
        sessions.push(session);
        return session;
      },
    },
    contextWindow
  );
  jobs.attach(PARENT, async ({ message, wake }) => {
    if (busy?.() === true) {
      return "due";
    }
    const session = {
      getBranch: () => loaded.branch as never,
      getEntries: () => [...loaded.elsewhere, ...loaded.branch] as never,
    };
    const place = () => JobMessage.placement(session, message);
    if (place() === "due") {
      if (message.customType === "subagent_notice") {
        noticed.push({ notice: message as SubagentNoticeMessage, wake });
      } else {
        delivered.push({ result: message as SubagentResultMessage, wake });
      }
      loaded.branch.push({ type: "custom_message", ...message });
    }
    return place();
  });
  const spawn = async (id: string): Promise<HeldSession> => {
    await loaded.call(id, { action: "spawn", prompt: `task ${id}` });
    await until(() => sessions.length > 0, "the child session");
    const session = sessions.shift()!;
    await until(() => session.promptCalls === 1, "the child prompt");
    return session;
  };
  return { ...loaded, jobs, delivered, noticed, spawn };
}

describe("subagent tool, synchronous", () => {
  test("spawn awaits the child and answers with its output", async () => {
    const session = new HeldSession();
    const { call, tool } = load({ createSession: async () => session });

    const result = call("call-1", { prompt: "say hi" });
    await until(() => session.promptCalls === 1, "the child prompt");
    session.finish("hi");

    expect(textOf(await result)).toBe("hi");
    expect(tool().description).toContain("return its answer");
  });

  test("the child runs on the session's subagent choice, and on the main agent's where there is none", async () => {
    const main = { provider: "test", id: "large" };
    const small = { provider: "test", id: "small" };
    const ran: { model: unknown; thinkingLevel: unknown }[] = [];
    const { call, ctx, branch } = load({
      createSession: async (parent, spec) => {
        ran.push({ model: parent.model, thinkingLevel: spec.thinkingLevel });
        const session = new HeldSession();
        session.finish("done");
        return session;
      },
    });
    Object.assign(ctx, {
      model: main,
      modelRegistry: { getAvailable: () => [main, small] },
    });
    const choose = (data: Record<string, unknown>): void => {
      branch.push({ type: "custom", customType: "pim-subagent-choice", data });
    };

    await call("call-1", { prompt: "inherit" });
    choose({ model: "test/small", thinking: "high" });
    await call("call-2", { prompt: "chosen" });
    choose({ model: "test/gone" });
    await call("call-3", { prompt: "unavailable" });

    expect(ran).toEqual([
      { model: main, thinkingLevel: "low" },
      { model: small, thinkingLevel: "high" },
      { model: main, thinkingLevel: "low" },
    ]);
  });

  test("the schema offers no job actions", async () => {
    const { call } = load({});

    await expect(
      call("call-1", { action: "status", prompt: "x" })
    ).rejects.toThrow("action");
  });
});

describe("subagent tool, in the background", () => {
  test("spawn returns a handle at once and the job runs on", async () => {
    const { call, jobs, delivered, spawn } = withJobs();

    const session = await spawn("call-1");
    const list = await call("call-2", { action: "status" });

    expect(jobs.list(PARENT).map((job) => job.id)).toEqual(["call-1"]);
    expect(textOf(list)).toStartWith("1 subagent job running:\n- S1 · 0s · ");
    expect(textOf(list)).toEndWith("0 turns · $0.00 · task call-1");
    session.finish("found it");
    await until(() => delivered.length === 1, "the result");
    expect(delivered[0]?.wake).toBe(true);
  });

  test("spawn details carry the job and the process that owns it", async () => {
    const { call, jobs } = withJobs();

    const result = await call("call-1", { action: "spawn", prompt: "task" });

    expect(textOf(result)).toBe(
      "Started job S1. To wait for it, end this turn: the job keeps running, and its result arrives on its own, starting a new turn if the session is idle. Don't sleep or poll to wait."
    );
    expect(result.details).toEqual({
      action: "spawn",
      jobId: "call-1",
      handle: "S1",
      prompt: "task",
      owner: { pid: process.pid, hostname: hostname() },
    });
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("allocates handles past spawns recorded on another branch", async () => {
    const { call, elsewhere, jobs } = withJobs();
    elsewhere.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "subagent",
        toolCallId: "old-branch",
        isError: false,
        details: { action: "spawn", jobId: "old-branch", handle: "j7" },
      },
    });
    const result = await call("new-branch", {
      action: "spawn",
      prompt: "task",
    });
    expect(result.details).toMatchObject({ handle: "S8" });
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("status lists every job, shows the one an id names in detail, and says when nothing runs", async () => {
    const { call, jobs, spawn } = withJobs();
    expect(textOf(await call("s0", { action: "status" }))).toBe(
      "No subagent jobs are running."
    );
    for (const id of ["a", "b"]) {
      const session = await spawn(id);
      session.emit({
        type: "tool_execution_start",
        toolCallId: `read-${id}`,
        toolName: "read",
        args: { path: id },
      });
    }

    const listed = await call("s1", { action: "status" });
    expect(textOf(listed)).toBe(
      [
        "2 subagent jobs running:",
        "- S1 · 0s · running read for 0s · 0 turns · $0.00 · task a",
        "- S2 · 0s · running read for 0s · 0 turns · $0.00 · task b",
      ].join("\n")
    );
    expect(listed.details).toMatchObject({ action: "status" });
    expect(listed.details).not.toHaveProperty("id");
    const listedJobs = (listed.details as { jobs: readonly object[] }).jobs;
    expect(listedJobs).toHaveLength(2);
    for (const job of listedJobs) {
      expect(Object.keys(job).sort()).toEqual([
        "activity",
        "contextTokens",
        "contextWindow",
        "cost",
        "handle",
        "id",
        "startedAt",
        "title",
        "turns",
        "waitingForReply",
      ]);
    }

    const extendedView = {
      ...jobs.resolve(PARENT, "S2"),
      contextTokens: 200,
      contextWindow: 1_000,
      extra: "live only",
    };
    using _resolve = spyOn(jobs, "resolve").mockReturnValueOnce(extendedView);
    const detailed = await call("s2", { action: "status", id: "S2" });
    expect(textOf(detailed)).toStartWith(
      "Job S2: running for 0s, 0 turns, $0.00\nActivity: running read for 0s\nPrompt: task b"
    );
    expect(JSON.parse(JSON.stringify(detailed.details))).toEqual({
      action: "status",
      id: "S2",
      jobs: [
        {
          id: "b",
          handle: "S2",
          title: "task b",
          activity: { label: "running read", since: 1_000 },
          startedAt: 1_000,
          turns: 0,
          cost: 0,
          contextTokens: 200,
          contextWindow: 1_000,
        },
      ],
    });
    expect(textOf(await call("s3", { action: "status", id: "a" }))).toStartWith(
      "Job S1: running for"
    );
    await expect(call("s4", { action: "status", id: "S9" })).rejects.toThrow(
      'No running subagent job with handle or id "S9"'
    );
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("stop returns the partial output directly without a separate delivery", async () => {
    const { call, delivered, spawn, jobs } = withJobs();
    const session = await spawn("call-1");
    session.emit({
      type: "message_end",
      message: assistant(["so far"], { stopReason: "toolUse" }),
    });

    const result = await call("s1", {
      action: "stop",
      id: "S1",
      reason: "wrong approach",
    });

    expect(textOf(result)).toStartWith(
      "[subagent job S1 stopped by agent: wrong approach]\nPartial output:\nso far"
    );
    expect(result.details).toMatchObject({
      action: "stop",
      jobIds: ["call-1"],
      reason: "wrong approach",
      result: { jobId: "call-1", state: "stopped" },
    });
    expect(jobs.hasPending(PARENT)).toBe(false);
    expect(delivered).toEqual([]);
  });

  test("stop protects only the target child's live bash jobs unless explicitly forced", async () => {
    const jobs = new Jobs({ now: () => 43_000 });
    const { call } = load({
      jobs,
      createSession: async (_parent, spec) => {
        const session = Object.assign(new HeldSession(), {
          sessionId: `child-${spec.callId}`,
        });
        return Object.assign(session, {
          jobs: new ChildJobs(jobs, session as unknown as AgentSession),
        });
      },
    });
    await call("a", { action: "spawn", prompt: "build" });
    await call("b", { action: "spawn", prompt: "review" });
    const command = `exec sleep 60\n# ${"x".repeat(1_000)}`;
    const run = await startBashCommand(command, 60_000, process.cwd());
    try {
      const bash = await run.foreground(undefined, {
        waitMs: 0,
        accept: (live) =>
          jobs.spawn("child-a", {
            callId: "build",
            lastHandle: 0,
            start: (_onChange, send) =>
              BashJob.of(command, { ...live, startedAt: 1_000 }, 60_000, send),
          }),
      });
      expect(bash.kind).toBe("detached");
      const status = await call("status", { action: "status", id: "S1" });
      expect(status.details).toMatchObject({
        jobs: [{ background: [{ handle: "B1", startedAt: 1_000 }] }],
      });

      const stop = { action: "stop", id: "S1", reason: "done" };
      await expect(call("stop", stop)).rejects.toThrow(
        /S1.*kill.*background bash.*\n[^\n]*B1.*42s.*exec sleep 60.{0,256}\nWait.*steer.*"force":true/u
      );
      await expect(call("no", { ...stop, force: false })).rejects.toThrow("B1");
      await expect(call("quoted", { ...stop, force: "true" })).rejects.toThrow(
        "force"
      );
      await call("sibling", { ...stop, id: "S2" });
      expect(jobs.hasRunning("child-a")).toBe(true);

      const result = await call("force", { ...stop, force: true });
      expect(result.details).toMatchObject({ result: { state: "stopped" } });
      expect(jobs.hasRunning("child-a")).toBe(false);
    } finally {
      await jobs.stopAll(PARENT, { by: "user" });
    }
  });

  test("a call with a prompt and no action is a spawn, as older sessions taught", async () => {
    const { call, jobs } = withJobs();

    const result = await call("call-1", { prompt: "task" });

    expect(result.details).toMatchObject({ action: "spawn", handle: "S1" });
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("a child's notify call shows its message, before any child has loaded the tool", () => {
    withJobs();
    const view = (args: unknown) =>
      Tools.viewOf({ name: Notify.TOOL, args, isPartial: true, cwd: "/" });

    expect(view({ message: "Ready\n  to review" })).toMatchObject({
      label: "Notify",
      title: [{ kind: "spans", spans: [{ text: '"Ready to review"' }] }],
    });
    expect(view({})).toMatchObject({
      title: [{ kind: "spans", spans: [{ text: "..." }] }],
    });
  });

  test("steer reaches the child", async () => {
    const { call, jobs, spawn } = withJobs();
    const session = await spawn("call-1");

    const result = await call("s1", {
      action: "steer",
      id: "S1",
      message: "skip docs",
    });

    expect(textOf(result)).toBe(
      "Sent to job S1; it reads it before its next step."
    );
    expect(result.details).toEqual({
      action: "steer",
      jobId: "call-1",
      message: "skip docs",
    });
    expect(session.steered).toEqual([ParentMessage.of("skip docs")]);
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test.each([
    [{ action: "spawn" }, 'subagent action="spawn" needs "prompt"'],
    [{ action: "stop", reason: "r" }, 'subagent action="stop" needs "id"'],
    [{ action: "stop", id: "x" }, 'subagent action="stop" needs "reason"'],
    [{ action: "steer", message: "m" }, 'subagent action="steer" needs "id"'],
    [{ action: "steer", id: "x" }, 'subagent action="steer" needs "message"'],
  ])("%j is refused with what it lacks", async (args, message) => {
    const { call } = withJobs();

    await expect(call("c", args)).rejects.toThrow(message);
  });
});

describe("prompt cache", () => {
  const payload = {
    system: [
      { type: "text", text: "sys", cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
        ],
      },
    ],
  };
  const extended = {
    system: [
      {
        type: "text",
        text: "sys",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    ],
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "hi",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
    ],
  };

  test("keeps the hour-long cache before, during and after a job", async () => {
    const { ctx, emit, spawn, delivered } = withJobs();
    Object.assign(ctx, { model: { api: "anthropic-messages" } });
    const request = () => emit("before_provider_request", { payload });

    expect(await request()).toEqual(extended);
    const session = await spawn("call-1");
    expect(await request()).toEqual(extended);
    session.finish("done");
    await until(() => delivered.length === 1, "the result");
    expect(await request()).toEqual(extended);
  });

  test("bash jobs do not surface in subagent actions", async () => {
    const { call, jobs } = withJobs();
    const settled = Promise.withResolvers<void>();
    jobs.spawn(PARENT, {
      callId: "other",
      lastHandle: 0,
      start: () => ({
        kind: "bash",
        title: "fake work",
        settled: settled.promise,
        stop: () => settled.resolve(),
        detail: () => "fake detail",
        result: (details) => ({
          customType: "bash_result",
          content: "done",
          display: true,
          details,
        }),
      }),
    });

    expect(textOf(await call("status", { action: "status" }))).toBe(
      "No subagent jobs are running."
    );
    for (const input of [
      { action: "status" },
      { action: "stop", reason: "done" },
      { action: "steer", message: "go" },
    ]) {
      await expect(call("action", { ...input, id: "B1" })).rejects.toThrow(
        "No running subagent job"
      );
    }
    expect(jobs.hasRunning(PARENT)).toBe(true);
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test.each([
    { api: "openai-completions" },
    {
      api: "anthropic-messages",
      compat: { supportsLongCacheRetention: false },
    },
  ])("leaves a model without hour-long caching alone: %j", async (model) => {
    const { ctx, emit } = withJobs();
    Object.assign(ctx, { model });
    expect(await emit("before_provider_request", { payload })).toBeUndefined();
  });
});

describe("subagent abort semantics", () => {
  test.each([true, false])(
    "a run that settles (aborted: %p) leaves the jobs running: only an explicit stop ends them",
    async (aborted) => {
      const { emit, jobs, spawn } = withJobs();
      await spawn("call-1");

      await emit("agent_start");
      await emit("agent_settled", { aborted });

      expect(jobs.hasRunning(PARENT)).toBe(true);
      await jobs.stopAll(PARENT, { by: "user" });
    }
  );
});

describe("subagent delivery at turn boundaries", () => {
  test("a busy run's turn boundary appends a held result once, continuing the run when it wakes", async () => {
    const { boundary, branch, jobs, spawn } = withJobs({ busy: () => true });
    const session = await spawn("call-1");
    session.finish("the answer");
    await until(() => !jobs.hasRunning(PARENT), "the job to finish");

    const proposal = await boundary("turn_end");

    expect(proposal).toMatchObject({
      entries: [
        {
          type: "custom_message",
          customType: "subagent_result",
          display: true,
          content:
            "[subagent job S1 done]\nthe answer\n\nNo other jobs running.",
          details: { jobId: "call-1", handle: "S1", state: "done" },
        },
      ],
      continue: true,
    });
    expect(await boundary("agent_before_settle")).toBeUndefined();
    expect(answers(branch, "call-1")).toBe(1);
    expect(jobs.hasPending(PARENT)).toBe(false);
  });

  test("a turn boundary holds a result whose spawn is on another branch until that branch is current", async () => {
    const { boundary, branch, elsewhere, emit, jobs, spawn } = withJobs({
      busy: () => true,
    });
    const session = await spawn("call-1");
    const spawned = {
      type: "message",
      message: { role: "toolResult", toolCallId: "call-1" },
    };
    elsewhere.push(spawned);
    session.finish("the answer");
    await until(() => !jobs.hasRunning(PARENT), "the job to finish");

    expect(await boundary("turn_end")).toBeUndefined();

    elsewhere.pop();
    branch.push(spawned);
    await emit("session_tree");

    expect((await boundary("turn_end"))?.entries).toHaveLength(1);
    expect(answers(branch, "call-1")).toBe(1);
  });

  test.each(["session_compact", "session_compact_failed", "session_tree"])(
    "%s retries the held results, as no run settles after it",
    async (event) => {
      let busy = true;
      const { delivered, emit, jobs, spawn } = withJobs({ busy: () => busy });
      const session = await spawn("call-1");
      session.finish("the answer");
      await until(() => !jobs.hasRunning(PARENT), "the job to finish");

      busy = false;
      await emit(event);
      await until(() => delivered.length === 1, "the delivery");

      expect(delivered[0]?.wake).toBe(true);
    }
  );

  test("an agent stop leaves no result for the next turn boundary", async () => {
    const { boundary, call, spawn } = withJobs({ busy: () => true });
    await spawn("call-1");
    await call("s1", { action: "stop", id: "S1", reason: "enough" });

    const proposal = await boundary("turn_end");

    expect(proposal).toBeUndefined();
  });

  test.each(["aborted", "error"])(
    "a turn that ends %s leaves its held results to the settled run, which delivers them",
    async (outcome) => {
      let busy = true;
      const { boundary, branch, delivered, emit, jobs, spawn } = withJobs({
        busy: () => busy,
      });
      const session = await spawn("call-1");
      session.finish("the answer");
      await until(() => !jobs.hasRunning(PARENT), "the job to finish");

      expect(await boundary("turn_end", outcome)).toBeUndefined();
      busy = false;
      await emit("agent_settled", { aborted: outcome === "aborted" });
      await until(() => delivered.length === 1, "the delivery");

      expect(delivered[0]?.wake).toBe(true);
      expect(answers(branch, "call-1")).toBe(1);
    }
  );
});

describe("child notify", () => {
  test("queued input skips a blocking question without consuming instructions or posting it", async () => {
    const events = createEventBus();
    const agent = new Agent({
      streamFn: () => {
        throw new Error("unexpected model call");
      },
    });
    const session = childSession(
      { sessionId: "child", agent } as never,
      events
    );
    const notify = new Notify(
      () => {
        throw new Error("unexpected question");
      },
      () => {}
    );
    let tool: ToolDefinition;
    notify.register({
      events,
      registerTool: (def: ToolDefinition) => {
        tool = def;
      },
    } as unknown as ExtensionAPI);
    const ask = (pending: boolean) =>
      tool.execute(
        "ask",
        { message: "Proceed?", waitForReply: true } as never,
        undefined,
        undefined,
        { hasPendingMessages: () => pending } as never
      );
    expect(textOf(await ask(true))).toContain("Question not sent");
    await session.steer("Check staging first");
    expect(textOf(await ask(false))).toContain("Question not sent");
    expect(agent.peekQueuedMessages()).toMatchObject([
      { content: [{ text: "Check staging first" }] },
    ]);
    expect(notify.waiting).toBe(false);
    expect(notify.reply("late")).toBe(false);
  });

  test("five minutes unanswered retracts a held question and immediately releases later steers", async () => {
    const { jobs, spawn, boundary } = withJobs({ busy: () => true });
    const session = await spawn("call-1");
    jest.useFakeTimers();
    try {
      const question = session.notify("Deploy?", true);
      jest.advanceTimersByTime(299_999);
      expect(jobs.list(PARENT)[0]?.waitingForReply).toBe(true);
      jest.advanceTimersByTime(1);
      expect(jobs.list(PARENT)[0]?.waitingForReply).toBeFalsy();
      await jobs.steer(PARENT, "S1", "Wait for review");
      expect(session.steered).toEqual([ParentMessage.of("Wait for review")]);
      expect(await question).toMatch(
        /Unanswered.*not approval.*independent work.*report the blocker.*not poll/
      );
      expect(await boundary("turn_end")).toBeUndefined();
    } finally {
      jest.useRealTimers();
      await jobs.stopAll(PARENT, { by: "user" });
    }
  });

  test("only explicit messages wake an idle parent, never context or progress", async () => {
    const { jobs, noticed, spawn } = withJobs({
      contextWindow: 100_000,
    });
    const session = await spawn("call-1");
    session.fill(41_000);
    session.fill(71_000);
    expect(jobs.list(PARENT)[0]?.contextTokens).toBe(71_000);
    expect(noticed).toEqual([]);
    await session.notify("Ready to test");
    expect(noticed).toMatchObject([
      {
        wake: true,
        notice: {
          details: {
            jobId: "call-1",
            handle: "S1",
            message: "Ready to test",
            waitForReply: false,
          },
        },
      },
    ]);
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("a busy parent gets each message and the final result exactly once", async () => {
    const { jobs, spawn, boundary } = withJobs({ busy: () => true });
    const session = await spawn("call-1");
    await session.notify("Ready");
    await session.notify("Ready");
    session.finish("Done");
    await until(() => !jobs.hasRunning(PARENT), "job to finish");
    expect(await boundary("turn_end")).toMatchObject({
      continue: true,
      entries: [
        { customType: "subagent_notice", details: { message: "Ready" } },
        { customType: "subagent_notice", details: { message: "Ready" } },
        { customType: "subagent_result" },
      ],
    });
    expect(await boundary("agent_before_settle")).toBeUndefined();
    expect(jobs.hasPending(PARENT)).toBe(false);
  });

  test("a message already in flight remains due after the result lands", async () => {
    const { jobs, spawn, branch } = withJobs();
    const release = Promise.withResolvers<void>();
    const manager = {
      getBranch: () => branch as never,
      getEntries: () => branch as never,
    };
    jobs.attach(PARENT, async (delivery) => {
      if (delivery.message.customType === "subagent_notice") {
        await release.promise;
      }
      if (delivery.due(manager)) {
        branch.push({ type: "custom_message", ...delivery.message });
      }
      return JobMessage.placement(manager, delivery.message);
    });
    const session = await spawn("call-1");
    await session.notify("Review the patch");
    session.finish("Done");
    await until(() => answers(branch, "call-1") === 1, "the result to land");
    release.resolve();
    await jobs.idle(PARENT);
    expect(answers(branch, "call-1", "subagent_notice")).toBe(1);
  });

  test("a busy parent isn't asked again after answering or cancelling a question", async () => {
    const { jobs, spawn, boundary } = withJobs({ busy: () => true });
    const session = await spawn("call-1");
    await session.notify("Ready for review");
    const answered = session.notify("Review now?", true);
    await jobs.steer(PARENT, "S1", "Yes");
    expect(await answered).toBe("Yes");
    const cancelled = session.notify("And deploy?", true);
    const stopping = jobs.stop(PARENT, "S1", { by: "agent" });
    await expect(cancelled).rejects.toThrow("cancelled");
    await stopping;
    expect(await boundary("turn_end")).toMatchObject({
      entries: [
        {
          customType: "subagent_notice",
          details: { message: "Ready for review" },
        },
      ],
    });
  });

  test("the next steer answers a blocking question once, with waiting visible until then", async () => {
    const { jobs, spawn, call, noticed } = withJobs();
    const session = await spawn("call-1");
    const waiting: boolean[] = [];
    const off = jobs.subscribe(PARENT, (views) =>
      waiting.push(!!views[0]?.waitingForReply)
    );
    const answer = session.notify("Which target?", true);
    expect(noticed[0]?.notice.content).toContain('action="steer"');
    expect(noticed[0]?.wake).toBe(true);
    for (const id of [undefined, "S1"]) {
      const status = await call("status", { action: "status", id });
      expect(textOf(status)).toContain("waiting for reply");
      expect(status.details).toMatchObject({
        jobs: [{ waitingForReply: true }],
      });
    }
    await call("steer", { action: "steer", id: "S1", message: "Linux" });
    expect(await answer).toBe("Linux");
    expect(waiting).toEqual([true, false]);
    off();
    await jobs.steer(PARENT, "S1", "Also check macOS");
    expect(session.steered).toEqual([ParentMessage.of("Also check macOS")]);
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("tool cancellation clears a wait; stopping the job cancels the next one", async () => {
    const { jobs, spawn } = withJobs();
    const session = await spawn("call-1");
    const controller = new AbortController();
    const first = session.notify("Proceed?", true, controller.signal);
    controller.abort();
    await expect(first).rejects.toThrow("cancelled");
    expect(jobs.list(PARENT)[0]?.waitingForReply).toBeFalsy();
    const second = session.notify("Continue?", true);
    const stopped = jobs.stop(PARENT, "S1", { by: "agent" });
    await expect(second).rejects.toThrow("cancelled");
    await stopped;
  });
});

describe("subagent reconcile", () => {
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;

  function spawnEntry(
    jobId: string,
    owner = { pid: 2 ** 22 + 1, hostname: hostname() }
  ): Entry {
    const details: SpawnDetails = {
      action: "spawn",
      jobId,
      handle: "j7",
      prompt: `task ${jobId}`,
      owner,
    };
    return {
      type: "message",
      id: `tr-${jobId}`,
      message: {
        role: "toolResult",
        toolCallId: jobId,
        toolName: "subagent",
        content: [{ type: "text", text: "Started" }],
        details,
        isError: false,
      },
    };
  }

  async function writeLog(
    jobId: string,
    messages: readonly unknown[]
  ): Promise<string> {
    const path = SubagentLogs.pathFor(PARENT, jobId)!;
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(
      path,
      line({
        type: "session",
        version: 3,
        id: "child",
        timestamp: "2026-11-08T00:00:00.000Z",
        cwd: "/work",
      }) +
        messages
          .map((message, index) =>
            line({
              type: "message",
              id: `m${index}`,
              parentId: index === 0 ? null : `m${index - 1}`,
              timestamp: "2026-11-08T00:00:01.000Z",
              message,
            })
          )
          .join("")
    );
    return path;
  }

  test("a lost job whose child finished is delivered as done, without waking", async () => {
    const { emit, branch, delivered } = withJobs();
    branch.push(spawnEntry("lost-done"));
    await writeLog("lost-done", [
      assistant(["looking"], { stopReason: "toolUse" }),
      assistant(["the answer"]),
    ]);

    await emit("session_start", { reason: "startup" });
    await until(() => delivered.length === 1, "the reconciled result");

    expect(delivered[0]?.wake).toBe(false);
    expect(delivered[0]?.result.content).toBe(
      "[subagent job j7 done]\nthe answer"
    );
    expect(delivered[0]?.result.details).toMatchObject({
      state: "done",
      handle: "j7",
      prompt: "task lost-done",
    });
    expect(delivered[0]?.result.details.usage.turns).toBe(2);
  });

  test("a lost job cut off mid-run is delivered as interrupted, pointing at its log", async () => {
    const { emit, branch, delivered } = withJobs();
    branch.push(spawnEntry("lost-mid"));
    const path = await writeLog("lost-mid", [
      assistant([], {
        stopReason: "toolUse",
        content: [
          { type: "text", text: "checking the parser" },
          {
            type: "toolCall",
            id: "t1",
            name: "mcp_lookup",
            arguments: { query: "callers" },
          },
        ],
      }),
    ]);

    await emit("agent_settled", { aborted: false });
    await until(() => delivered.length === 1, "the reconciled result");

    expect(delivered[0]?.result.details.state).toBe("interrupted");
    expect(delivered[0]?.result.details.logPath).toBe(path);
    expect(delivered[0]?.result.content).toBe(
      `[subagent job j7 interrupted]\nThe process running this job ended before it finished; full log at ${path}.\nPartial output:\nchecking the parser\nRecent tool calls:\n- mcp_lookup callers (running)`
    );
  });

  test("a lost job whose notice landed is still answered with its result", async () => {
    const { emit, branch, delivered } = withJobs();
    branch.push(spawnEntry("noticed"), {
      type: "custom_message",
      customType: "subagent_notice",
      details: {
        jobId: "noticed",
        handle: "j7",
        contextTokens: 50,
        contextWindow: 100,
      },
    });
    await writeLog("noticed", [assistant(["the answer"])]);

    await emit("session_start", { reason: "startup" });
    await until(() => delivered.length === 1, "the reconciled result");

    expect(delivered[0]?.result.details.state).toBe("done");
  });

  test("leaves answered spawns, live jobs and other live processes' jobs alone", async () => {
    const { emit, branch, delivered, spawn, jobs } = withJobs();
    await spawn("live");
    for (const jobId of ["answered", "live", "elsewhere", "other-host"]) {
      await writeLog(jobId, [assistant(["done"])]);
    }
    branch.push(
      spawnEntry("answered"),
      {
        type: "custom_message",
        customType: "subagent_result",
        details: { jobId: "answered" },
      },
      spawnEntry("live", { pid: process.pid, hostname: hostname() }),
      spawnEntry("elsewhere", { pid: process.ppid, hostname: hostname() }),
      spawnEntry("other-host", { pid: 2 ** 22 + 1, hostname: "not-this-host" })
    );

    await emit("session_start", { reason: "startup" });

    expect(delivered).toEqual([]);
    await jobs.stopAll(PARENT, { by: "user" });
  });

  test("a forked session leaves the jobs it copied to the session that spawned them", async () => {
    const { emit, branch, delivered } = withJobs();
    branch.push(
      spawnEntry("copied", { pid: process.pid, hostname: hostname() })
    );

    await emit("session_start", { reason: "fork" });

    expect(delivered).toEqual([]);
  });

  test("a job that reports while reconcile reads another log is recorded once", async () => {
    const { emit, branch, spawn } = withJobs();
    const session = await spawn("live");
    branch.push(
      spawnEntry("lost"),
      spawnEntry("live", { pid: process.pid, hostname: hostname() })
    );
    await writeLog("lost", [assistant(["lost answer"])]);
    await writeLog("live", [assistant(["live answer"])]);

    const reconciling = emit("agent_settled", { aborted: false });
    session.finish("live answer");
    await reconciling;
    await until(() => answers(branch, "lost") === 1, "the lost result");

    expect(answers(branch, "live")).toBe(1);
  });

  test("does not recover an answered spawn shared with a sibling branch", async () => {
    const { ctx, branch, elsewhere, jobs } = withJobs();
    branch.push(spawnEntry("shared"));
    elsewhere.push({
      type: "custom_message",
      customType: "subagent_result",
      details: { jobId: "shared" },
    });
    await writeLog("shared", [assistant(["done"])]);
    using recover = spyOn(jobs, "recover");

    await SubagentReconcile.run(jobs, ctx.sessionManager);

    expect(recover).not.toHaveBeenCalled();
  });

  test("reconciles a lost job once, however often it runs", async () => {
    const { emit, branch, delivered } = withJobs();
    branch.push(spawnEntry("once"));
    await writeLog("once", [assistant(["done"])]);

    await Promise.all([
      emit("session_start", { reason: "startup" }),
      emit("agent_settled", { aborted: false }),
    ]);
    await until(() => delivered.length === 1, "the reconciled result");
    await Promise.resolve();

    expect(delivered).toHaveLength(1);
  });
});
