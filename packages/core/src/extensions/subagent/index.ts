import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  BoundaryResult,
  BoundaryState,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import { Format } from "../../shared/Format";
import { Json } from "../../shared/Json";
import { SubagentLogs } from "../../shared/SubagentLogs";
import { Tools } from "../../shared/Tools";
import { subagentView } from "./render";
import {
  subagentSchema,
  syncSubagentSchema,
  type SubagentInput,
  type SubagentToolDetails,
} from "./schema";
import { JobLine } from "./JobLine";
import { JobMessage } from "./JobMessage";
import { LongCache } from "./LongCache";
import { SubagentChoice } from "./SubagentChoice";
import type { JobView, SubagentJobs } from "./SubagentJobs";
import { SubagentReconcile } from "./SubagentReconcile";
import {
  runSubagent,
  startSubagent,
  subagentParent,
  type CreateSubagentSession,
  type SubagentDetails,
} from "./subagent";

export type SubagentOptions = {
  /** Omit to run every spawn synchronously, as in print mode. */
  readonly jobs?: SubagentJobs;
  /** Defaults to a pi SDK session. */
  readonly createSession?: CreateSubagentSession;
};

type Result = AgentToolResult<SubagentToolDetails>;

type ParentSession = ExtensionContext["sessionManager"];

const SHARED =
  "Subagents inherit the active tools, except subagent, and run on the model and thinking level this session sets for them; output is capped at 32KB.";

const SYNC_DESCRIPTION =
  "Run a task in an isolated subagent with a fresh context and return its answer. " +
  "Multiple calls in one turn run in parallel. " +
  SHARED;

/** Models wait in place rather than end a turn mid-answer, so say that ending it is how to wait. */
const WAIT_HINT =
  "You will be woken with its result. To wait for it, end your turn; your reply continues when it lands. Don't sleep or call status to wait.";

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

function status(
  jobs: SubagentJobs,
  parentSessionId: string,
  input: SubagentInput
): Result {
  if (input.id === undefined) {
    const found = jobs.list(parentSessionId);
    return {
      content: text(list(found, jobs.now())),
      details: { action: "status", jobs: found },
    };
  }
  const job = jobs.resolve(parentSessionId, input.id);
  return {
    content: text(jobs.peek(parentSessionId, input.id)),
    details: { action: "status", jobs: [job], id: input.id },
  };
}

async function stop(
  jobs: SubagentJobs,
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
  const result = await jobs.stop(parentSessionId, target, {
    by: "agent",
    reason: input.reason,
  });
  return {
    content: text(result.content),
    details: {
      action: "stop",
      jobIds: [result.details.jobId],
      reason: input.reason,
      result: result.details,
    },
  };
}

async function steer(
  jobs: SubagentJobs,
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
  const job = await jobs.steer(parentSessionId, input.id, input.message);
  return {
    content: text(
      `Sent to job ${job.handle}; it reads it before its next step.`
    ),
    details: { action: "steer", jobId: job.id, message: input.message },
  };
}

/** A turn boundary appends the held job messages that are not on the branch yet, and continues the run if one wakes. */
function boundary(
  jobs: SubagentJobs,
  event: BoundaryState,
  session: ParentSession
): BoundaryResult | undefined {
  if (event.outcome !== "completed") {
    return undefined;
  }
  const due = jobs.due(session.getSessionId(), (message) =>
    JobMessage.placement(session, message)
  );
  if (due.length === 0) {
    return undefined;
  }
  return {
    entries: [
      ...event.entries,
      ...due.map(({ message }) => ({
        type: "custom_message" as const,
        customType: message.customType,
        content: message.content,
        display: message.display,
        details: message.details,
      })),
    ],
    ...(due.some((delivery) => delivery.wake) ? { continue: true } : {}),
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
        prompt,
        lastHandle: SubagentReconcile.lastHandle(entries),
        start: (onChange) =>
          startSubagent(prompt, parent, { ...run, onChange }),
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

    let reconciling = Promise.resolve();
    const reconcile = (session: ParentSession): Promise<void> => {
      reconciling = reconciling
        .then(() => SubagentReconcile.run(jobs, session))
        .catch((err: unknown) => {
          console.warn("[subagent] reconcile failed:", err);
        });
      return reconciling;
    };

    /** Reconciles, then retries the held messages, a macrotask after the event. */
    const retry = (_event: unknown, ctx: ExtensionContext): void => {
      const session = ctx.sessionManager;
      setTimeout(() => {
        void reconcile(session).then(() => jobs.flush(session.getSessionId()));
      }, 0);
    };

    pi.on("session_start", async (_event, ctx) => {
      await reconcile(ctx.sessionManager);
    });
    pi.on("turn_end", (event, ctx) =>
      boundary(jobs, event, ctx.sessionManager)
    );
    pi.on("agent_before_settle", (event, ctx) =>
      boundary(jobs, event, ctx.sessionManager)
    );
    pi.on("before_provider_request", (event, ctx) =>
      ctx.model !== undefined &&
      LongCache.supports(ctx.model) &&
      jobs.hasRunning(ctx.sessionManager.getSessionId())
        ? LongCache.extend(event.payload)
        : undefined
    );
    pi.on("agent_settled", retry);
    pi.on("session_compact", retry);
    pi.on("session_compact_failed", retry);
    pi.on("session_tree", retry);
  };
}
