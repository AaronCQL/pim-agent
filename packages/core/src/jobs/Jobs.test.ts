import { expect, mock, spyOn, test } from "bun:test";
import type {
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

import { JobLine } from "./JobLine";
import { JobMessage } from "./JobMessage";
import type { JobKind, JobResultType } from "./JobMessageKinds";
import { JobSession } from "./JobSession";
import type { JobWorker } from "./JobWorker";
import { Jobs } from "./Jobs";

const PARENT = "parent";

function worker(kind: JobKind, customType: JobResultType) {
  const done = Promise.withResolvers<string>();
  const worker: JobWorker<string> = {
    kind,
    title: "fake work",
    settled: done.promise,
    stop: () => done.reject(new Error("stopped")),
    detail: ({ handle }) => `Working on ${handle}`,
    result: (job, { outcome, stop, stillRunning }) => ({
      customType,
      content: outcome.ok ? outcome.result : "failed",
      display: true,
      details: { ...job, stop, stillRunning },
    }),
  };
  return { worker, finish: done.resolve };
}

function spawnEntry(
  toolName: string,
  jobId: string,
  handle: string
): SessionEntry {
  return {
    type: "message",
    id: jobId,
    parentId: null,
    timestamp: "",
    message: {
      role: "toolResult",
      toolCallId: jobId,
      toolName,
      details: { action: "spawn", jobId, handle },
      content: [],
      isError: false,
      timestamp: 0,
    },
  };
}

function customEntry(message: JobMessage): SessionEntry {
  return {
    ...message,
    type: "custom_message",
    id: "answer",
    parentId: null,
    timestamp: "",
  };
}

test("workers share handles across kinds, including spawns on other branches", () => {
  const jobs = new Jobs();
  const elsewhere = [spawnEntry("bash", "old-bash", "j6")];
  const branch = [spawnEntry("subagent", "old-agent", "j2")];
  const lastHandle = Jobs.lastHandle([...elsewhere, ...branch]);
  const subagent = worker("subagent", "subagent_result");
  const bash = worker("bash", "bash_result");
  const first = jobs.spawn(PARENT, {
    callId: "agent",
    lastHandle,
    start: () => subagent.worker,
  });
  const second = jobs.spawn(PARENT, {
    callId: "bash",
    lastHandle,
    start: () => bash.worker,
  });

  expect([first.handle, second.handle]).toEqual(["j7", "j8"]);
  expect(jobs.list(PARENT, "subagent")).toEqual([first]);
  expect(jobs.list(PARENT)).toEqual([first, second]);
});

test.each(["throw", "reject"])(
  "stop still signals other workers and falls back after grace when a worker fails (%s)",
  async (failure) => {
    const error = new Error("stop failed");
    const grace = Promise.withResolvers<void>();
    const rejectedStop = Promise.withResolvers<void>();
    const jobs = new Jobs({ grace: () => grace.promise });
    const first = worker("bash", "bash_result");
    const second = worker("bash", "bash_result");
    const secondStop = mock(() => second.finish("stopped"));
    using warning = spyOn(console, "warn").mockImplementation(() => {});

    jobs.spawn(PARENT, {
      callId: "first",
      lastHandle: 0,
      start: () => ({
        ...first.worker,
        stop: () => {
          if (failure === "throw") {
            throw error;
          }
          return rejectedStop.promise;
        },
      }),
    });
    jobs.spawn(PARENT, {
      callId: "second",
      lastHandle: 0,
      start: () => ({ ...second.worker, stop: secondStop }),
    });

    const stopping = jobs.stopAll(PARENT, { by: "user" });
    expect(secondStop).toHaveBeenCalledTimes(1);
    if (failure === "reject") {
      rejectedStop.reject(error);
    }
    await second.worker.settled;
    expect(jobs.list(PARENT).map((job) => job.id)).toEqual(["first"]);
    expect(warning).toHaveBeenCalledWith(
      "[jobs] stopping job first failed:",
      error
    );

    grace.resolve();
    expect(await stopping).toBe(2);
    expect(jobs.list(PARENT)).toEqual([]);
    expect(
      jobs.due(PARENT, () => "due").map(({ message }) => message.details.jobId)
    ).toEqual(["second", "first"]);
  }
);

test("a worker without usage or steer finishes through the shared branch and boundary hooks", async () => {
  const jobs = new Jobs({ now: () => 1000 });
  const bash = worker("bash", "bash_result");
  const view = jobs.spawn(PARENT, {
    callId: "call",
    lastHandle: 0,
    start: () => bash.worker,
  });
  expect(jobs.list(PARENT)).toEqual([
    {
      id: "call",
      handle: "j1",
      kind: "bash",
      title: "fake work",
      startedAt: 1000,
    },
  ]);
  expect(JobLine.parts(view, 2000)).toEqual({
    handle: "j1",
    stats: [],
    elapsed: "1s",
  });
  expect(JobLine.text(view, 2000)).toBe("- j1 · 1s · fake work");
  expect(jobs.peek(PARENT, "j1")).toBe("Working on j1");
  await expect(jobs.steer(PARENT, "j1", "go")).rejects.toThrow(
    "does not support steering"
  );

  const handlers = new Map<
    string,
    (event: unknown, ctx: ExtensionContext) => unknown
  >();
  const pi = {
    on: (event: string, handler: never) => handlers.set(event, handler),
  } as unknown as ExtensionAPI;
  const spawn = spawnEntry("bash", "call", "j1");
  let branch: SessionEntry[] = [];
  const session = {
    getSessionId: () => PARENT,
    getBranch: () => branch,
    getEntries: () => [spawn, ...branch],
  };
  const ctx = { sessionManager: session } as unknown as ExtensionContext;
  const events: string[] = [];
  await JobSession.extension(jobs, [
    {
      kind: "bash",
      run: async (_jobs, parent) => {
        events.push(parent.getSessionId());
      },
    },
  ])(pi);
  await handlers.get("session_start")!({}, ctx);
  expect(events).toEqual([PARENT]);

  bash.finish("completed fake work");
  await bash.worker.settled;
  expect(jobs.list(PARENT)).toEqual([]);
  const boundary = () =>
    handlers.get("turn_end")!({ outcome: "completed", entries: [] }, ctx) as
      | BoundaryResult
      | undefined;
  expect(boundary()).toBeUndefined();
  expect(jobs.hasDue(PARENT)).toBe(false);
  branch = [spawn];
  const proposal = boundary();
  expect(proposal?.continue).toBe(true);
  const [entry] = proposal?.entries ?? [];
  expect(entry).toMatchObject({
    type: "custom_message",
    content: "completed fake work",
    details: { jobId: "call", handle: "j1" },
  });
  const plain = JSON.parse(JSON.stringify(entry)) as JobMessage;
  expect(plain.details).toEqual({
    jobId: "call",
    handle: "j1",
    stillRunning: [],
  });
  expect(JobMessage.key(plain)).toBe("bash_result:call");
  expect(JobMessage.keyOf(plain)).toBe("bash_result:call");
  expect(
    JobMessage.keyOf({ ...plain, customType: "unrelated" })
  ).toBeUndefined();
  expect(JobMessage.placement(session, plain)).toBe("due");
  branch.push(customEntry(plain));
  expect(JobMessage.placement(session, plain)).toBe("landed");
  expect(boundary()).toBeUndefined();
  expect(jobs.hasPending(PARENT)).toBe(false);
});
