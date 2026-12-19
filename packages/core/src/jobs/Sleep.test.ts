import { describe, expect, jest, test } from "bun:test";
import { Agent } from "@earendil-works/pi-agent-core";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { createEventBus } from "@earendil-works/pi-coding-agent";
import { childSession } from "../extensions/subagent/subagent";
import type { JobWorker } from "./JobWorker";
import { Jobs } from "./Jobs";
import { Sleep } from "./Sleep";

const PARENT = "parent";
const ASTRA = { id: "gpt-6.3-astra", provider: "openai-codex" };
const SOL = { id: "gpt-6.2-sol", provider: "openai-codex" };

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

function load(model: unknown = ASTRA) {
  const jobs = new Jobs();
  let tool: ToolDefinition | undefined;
  let active = ["read", "bash"];
  const handlers = new Map<string, Handler[]>();
  const events = createEventBus();
  const pi = {
    events,
    registerTool: (def: ToolDefinition) => {
      tool = def;
    },
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
  } as unknown as ExtensionAPI;
  Sleep.register(pi, jobs);
  const ctx = {
    model,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => PARENT },
  } as unknown as ExtensionContext;

  const emit = async (event: string, payload: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(event) ?? []) {
      await handler({ type: event, ...payload }, ctx);
    }
  };
  const sleep = (durationMs: number, signal?: AbortSignal) =>
    tool!.execute(
      "sleep-1",
      { duration_ms: durationMs } as never,
      signal,
      undefined,
      ctx as never
    ) as Promise<AgentToolResult<{ readonly woken: boolean }>>;
  const spawn = () => {
    const done = Promise.withResolvers<string>();
    const worker: JobWorker<string> = {
      kind: "bash",
      title: "slow",
      settled: done.promise,
      stop: () => done.reject(new Error("stopped")),
      detail: () => "",
      result: (job, end) => ({
        customType: "bash_result",
        content: "done",
        display: true,
        details: { ...job, stop: end.stop, stillRunning: end.stillRunning },
      }),
    };
    jobs.spawn(PARENT, { callId: "job-1", lastHandle: 0, start: () => worker });
    return () => done.resolve("done");
  };
  return {
    ctx,
    events,
    tool: () => tool!,
    active: () => active,
    emit,
    sleep,
    spawn,
  };
}

function textOf(result: AgentToolResult<unknown>): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}

const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sleep hint", () => {
  test("Astra is told to sleep, every other model to end its turn", () => {
    expect(Sleep.hint(ASTRA as never)).toStartWith(
      "To wait for it, call sleep"
    );
    for (const model of [SOL, { id: "claude-opus-5-5" }, undefined]) {
      expect(Sleep.hint(model as never)).toStartWith(
        "To wait for it, end this turn"
      );
    }
  });
});

describe("sleep tool", () => {
  test("is active only for a run on a model that suits it", async () => {
    const astra = load(ASTRA);
    expect(astra.tool().defaultActive).toBe(false);
    await astra.emit("before_agent_start");
    expect(astra.active()).toEqual(["read", "bash", "sleep"]);

    const sol = load(SOL);
    sol.tool();
    await sol.emit("before_agent_start");
    expect(sol.active()).toEqual(["read", "bash"]);
  });

  test("a job's result wakes it", async () => {
    const { sleep, spawn } = load();
    const finish = spawn();
    const slept = sleep(60_000);
    finish();
    const result = await slept;

    expect(result.details.woken).toBe(true);
    expect(textOf(result)).toEndWith("Sleep interrupted by new input.");
  });

  test("a result already waiting for the turn boundary ends it at once", async () => {
    const { sleep, spawn } = load();
    spawn()();
    await macrotask();

    expect((await sleep(60_000)).details.woken).toBe(true);
  });

  test("a direct orchestrator steer wakes only its sleeping child", async () => {
    const child = load();
    const sibling = load();
    const abort = new AbortController();
    const other = sibling.sleep(60_000, abort.signal);
    const sleeping = child.sleep(60_000, abort.signal);
    const session = childSession(
      { sessionId: "child", agent: { steer: () => {} } } as never,
      child.events
    );
    await session.steer("/review the parser");
    abort.abort();
    await expect(other).rejects.toThrow("Sleep aborted");
    expect((await sleeping).details.woken).toBe(true);
  });

  test("a direct steer queued before sleep interrupts it until delivered, not for a follow-up", async () => {
    const { events, sleep } = load();
    const agent = new Agent({
      streamFn: () => {
        throw new Error("unexpected model call");
      },
    });
    const session = childSession(
      { sessionId: "child", agent } as never,
      events
    );
    await session.steer("change target");
    expect((await sleep(60_000)).details.woken).toBe(true);
    expect(agent.peekQueuedMessages()).toMatchObject([
      { content: [{ text: "change target" }] },
    ]);
    agent.clearSteeringQueue();
    agent.followUp({ role: "user", content: "later", timestamp: Date.now() });
    expect((await sleep(1)).details.woken).toBe(false);
  });

  test("a queued user steer interrupts sleep, but a pending follow-up and a delivered steer do not", async () => {
    const { ctx, sleep, emit } = load();
    ctx.hasPendingMessages = () => true;
    jest.useFakeTimers();
    try {
      await emit("input", { streamingBehavior: "followUp" });
      const first = sleep(100);
      jest.advanceTimersByTime(100);
      expect((await first).details.woken).toBe(false);
      await emit("input", { streamingBehavior: "steer" });
      jest.advanceTimersByTime(1);
      expect((await sleep(60_000)).details.woken).toBe(true);
      await emit("message_start", { message: { role: "user" } });
      const next = sleep(100);
      jest.advanceTimersByTime(100);
      expect((await next).details.woken).toBe(false);

      await emit("input", { streamingBehavior: "steer" });
      ctx.hasPendingMessages = () => false; // queue taken back
      await emit("input", { streamingBehavior: "followUp" });
      ctx.hasPendingMessages = () => true;
      const replaced = sleep(100);
      jest.advanceTimersByTime(100);
      expect((await replaced).details.woken).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a steer wakes it; a follow-up does not", async () => {
    const { sleep, spawn, emit } = load();
    const finish = spawn();
    let settled = false;
    const slept = sleep(60_000).finally(() => {
      settled = true;
    });

    await emit("input", { streamingBehavior: "followUp" });
    await macrotask();
    expect(settled).toBe(false);

    await emit("input", { streamingBehavior: "steer" });
    expect((await slept).details.woken).toBe(true);
    finish();
  });

  test("runs its full duration when nothing arrives", async () => {
    const result = await load().sleep(1);

    expect(result.details.woken).toBe(false);
    expect(textOf(result)).toMatch(
      /^Wall time: [\d.]+ seconds\nSleep completed\.$/
    );
  });

  test("an abort ends it with an error", async () => {
    const controller = new AbortController();
    const slept = load().sleep(60_000, controller.signal);
    controller.abort();

    await expect(slept).rejects.toThrow("Sleep aborted.");
  });
});
