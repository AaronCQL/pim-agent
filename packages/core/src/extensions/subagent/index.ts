import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import { JobLine } from "../../jobs/JobLine";
import { Jobs, type JobView } from "../../jobs/Jobs";
import { Format } from "../../shared/Format";
import { Json } from "../../shared/Json";
import { SubagentLogs } from "../../shared/SubagentLogs";
import { Tools } from "../../shared/Tools";
import { subagentView } from "./render";
import {
  subagentSchema,
  syncSubagentSchema,
  type StatusDetails,
  type SubagentInput,
  type SubagentToolDetails,
} from "./schema";
import { LongCache } from "./LongCache";
import { SubagentChoice } from "./SubagentChoice";
import { SubagentReconcile } from "./SubagentReconcile";
import { SubagentResult } from "./SubagentResult";
import { SubagentWorker } from "./SubagentWorker";
import {
  runSubagent,
  startSubagent,
  subagentParent,
  type CreateSubagentSession,
  type SubagentDetails,
} from "./subagent";

export type SubagentOptions = {
  /** Omit to run every spawn synchronously, as in print mode. */
  readonly jobs?: Jobs;
  /** Defaults to a pi SDK session. */
  readonly createSession?: CreateSubagentSession;
};

type Result = AgentToolResult<SubagentToolDetails>;

const SHARED =
  "Subagents inherit the active tools, except subagent, and run on the model and thinking level this session sets for them; output is capped at 32KB.";

const SYNC_DESCRIPTION =
  "Run a task in an isolated subagent with a fresh context and return its answer. " +
  "Multiple calls in one turn run in parallel. " +
  SHARED;

const WAIT_HINT =
  "To wait for it, end this turn: the job keeps running, and its result arrives on its own, starting a new turn if the session is idle. Don't sleep or call status to wait.";

const ASYNC_DESCRIPTION =
  "Run tasks in background subagents, each with a fresh context. " +
  "A spawn returns a handle (j1) at once; its result arrives later as a subagent_result message that wakes you. " +
  SHARED;

function text(value: string): Result["content"] {
  return [{ type: "text", text: value }];
}

function need(
  action: string,
  field: string,
  what: string,
  example: string
): never {
  throw new Error(
    `subagent action="${action}" needs "${field}": ${what}. Example: ${example}`
  );
}

function prepareArguments(args: unknown): SubagentInput {
  const record = Json.asRecord(args);
  return (
    record !== undefined && record["action"] === undefined && "prompt" in record
      ? { ...record, action: "spawn" }
      : args
  ) as SubagentInput;
}

function list(jobs: readonly JobView[], now: number): string {
  return jobs.length === 0
    ? "No subagent jobs are running."
    : [
        `${Format.count(jobs.length, "subagent job")} running:`,
        ...jobs.map((job) => JobLine.text(job, now)),
      ].join("\n");
}

function statusDetails(views: readonly JobView[]): StatusDetails["jobs"] {
  return views.map((job) => ({
    id: job.id,
    handle: job.handle,
    title: job.title,
    startedAt: job.startedAt,
    turns: job.turns,
    cost: job.cost,
    contextTokens: job.contextTokens,
    contextWindow: job.contextWindow,
  }));
}

function status(
  jobs: Jobs,
  parentSessionId: string,
  input: SubagentInput
): Result {
  if (input.id === undefined) {
    const found = jobs.list(parentSessionId, SubagentWorker.scope.kind);
    return {
      content: text(list(found, jobs.now())),
      details: { action: "status", jobs: statusDetails(found) },
    };
  }
  const job = jobs.resolve(parentSessionId, input.id, SubagentWorker.scope);
  return {
    content: text(jobs.peek(parentSessionId, input.id, SubagentWorker.scope)),
    details: { action: "status", jobs: statusDetails([job]), id: input.id },
  };
}

async function stop(
  jobs: Jobs,
  parentSessionId: string,
  input: SubagentInput
): Promise<Result> {
  const target = input.id;
  if (target === undefined) {
    need(
      "stop",
      "id",
      "the job to stop",
      '{"action":"stop","id":"j1","reason":"no longer needed"}'
    );
  }
  if (input.reason === undefined) {
    need(
      "stop",
      "reason",
      "why you are stopping it, in a few words",
      `{"action":"stop","id":"${target}","reason":"no longer needed"}`
    );
  }
  const result = await jobs.stop(
    parentSessionId,
    target,
    {
      by: "agent",
      reason: input.reason,
    },
    SubagentWorker.scope
  );
  return {
    content: text(result.content),
    details: {
      action: "stop",
      jobIds: [result.details.jobId],
      reason: input.reason,
      result: SubagentResult.detailsOf(result)!,
    },
  };
}

async function steer(
  jobs: Jobs,
  parentSessionId: string,
  input: SubagentInput
): Promise<Result> {
  if (input.id === undefined) {
    need(
      "steer",
      "id",
      "the job to steer",
      '{"action":"steer","id":"j1","message":"..."}'
    );
  }
  if (input.message === undefined) {
    need(
      "steer",
      "message",
      "what to tell the job",
      `{"action":"steer","id":"${input.id}","message":"..."}`
    );
  }
  const job = await jobs.steer(
    parentSessionId,
    input.id,
    input.message,
    SubagentWorker.scope
  );
  return {
    content: text(
      `Sent to job ${job.handle}; it reads it before its next step.`
    ),
    details: { action: "steer", jobId: job.id, message: input.message },
  };
}

export default function (options: SubagentOptions = {}): ExtensionFactory {
  return (pi: ExtensionAPI): void => {
    SubagentLogs.installSweeper();
    const jobs = options.jobs;

    const spawn = async (
      callId: string,
      input: SubagentInput,
      signal: AbortSignal | undefined,
      onUpdate: AgentToolUpdateCallback<SubagentDetails> | undefined,
      ctx: ExtensionContext
    ): Promise<Result> => {
      const prompt = input.prompt;
      if (prompt === undefined) {
        need(
          "spawn",
          "prompt",
          "the complete, self-contained task",
          '{"action":"spawn","prompt":"Find every caller of parseConfig and say which are tests"}'
        );
      }
      const entries = ctx.sessionManager.getEntries();
      const child = SubagentChoice.resolve(
        SubagentChoice.read(entries),
        { model: ctx.model, thinkingLevel: pi.getThinkingLevel() },
        () => ctx.modelRegistry.getAvailable()
      );
      const run = {
        callId,
        activeToolNames: pi.getActiveTools(),
        thinkingLevel: child.thinkingLevel,
        ...(child.backup === undefined ? {} : { backup: child.backup }),
        ...(options.createSession === undefined
          ? {}
          : { createSession: options.createSession }),
      };
      const parent = subagentParent(ctx, child.model);
      if (jobs === undefined) {
        return await runSubagent(prompt, parent, { ...run, signal, onUpdate });
      }
      const job = jobs.spawn(ctx.sessionManager.getSessionId(), {
        callId,
        lastHandle: Jobs.lastHandle(entries),
        start: (onChange) =>
          SubagentWorker.of(
            prompt,
            startSubagent(prompt, parent, { ...run, onChange })
          ),
      });
      return {
        content: text(`Started job ${job.handle}. ${WAIT_HINT}`),
        details: {
          action: "spawn",
          jobId: callId,
          handle: job.handle,
          prompt,
          owner: SubagentReconcile.owner(),
        },
      };
    };

    Tools.register<typeof subagentSchema, SubagentToolDetails>(pi, {
      name: "subagent",
      label: "subagent",
      ...(jobs === undefined
        ? {
            description: SYNC_DESCRIPTION,
            // The sync input is SubagentInput minus `action`; execute dispatches on `jobs`.
            parameters: syncSubagentSchema as unknown as typeof subagentSchema,
          }
        : {
            description: ASYNC_DESCRIPTION,
            parameters: subagentSchema,
            prepareArguments,
          }),
      renderShell: "self",
      effect: { kind: "unbounded" },
      executionMode: "parallel",
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const input = params as SubagentInput;
        if (jobs === undefined || input.action === "spawn") {
          return await spawn(toolCallId, input, signal, onUpdate, ctx);
        }
        const parentSessionId = ctx.sessionManager.getSessionId();
        switch (input.action) {
          case "status":
            return status(jobs, parentSessionId, input);
          case "stop":
            return await stop(jobs, parentSessionId, input);
          case "steer":
            return await steer(jobs, parentSessionId, input);
        }
      },
      toViewModel: subagentView,
    });

    if (jobs === undefined) {
      return;
    }

    pi.on("before_provider_request", (event, ctx) =>
      ctx.model !== undefined &&
      LongCache.supports(ctx.model) &&
      jobs.hasRunning(
        ctx.sessionManager.getSessionId(),
        SubagentWorker.scope.kind
      )
        ? LongCache.extend(event.payload)
        : undefined
    );
  };
}
