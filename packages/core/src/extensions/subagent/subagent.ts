import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  AgentSession,
  AgentSessionEvent,
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionContext,
  InlineExtension,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  createEventBus,
  type EventBus,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model, Usage, UserMessage } from "@earendil-works/pi-ai";
import { Errors } from "../../shared/Errors";
import type { PimExtensionName } from "../../shared/ExtensionToggles";
import { SubagentLogs } from "../../shared/SubagentLogs";
import { Tools } from "../../shared/Tools";
import { MessageText } from "../../session/MessageText";
import { ParentMessage } from "../../session/ParentMessage";
import { PlainPainter } from "../../view/PlainPainter";
import { OutputBudget } from "../../shared/OutputBudget";
import { JobLine } from "../../jobs/JobLine";
import type { JobUsage } from "../../jobs/JobWorker";
import type { Jobs } from "../../jobs/Jobs";
import { Sleep } from "../../jobs/Sleep";
import { CoreExtensions } from "../CoreExtensions";
import { Notify } from "./Notify";
import { ChildJobs } from "./ChildJobs";
import { formatTopLine } from "./render";

const PER_TASK_OUTPUT_CAP = 32 * 1024;
const SUBAGENT_TOOL_NAME = "subagent";
// Typed, so renaming the extension breaks the build instead of silently lifting the ban.
const SUBAGENT_EXTENSION: PimExtensionName = "subagent";
const RECENT_TOOLS = 10;
export const UPDATE_INTERVAL_MS = 100;
/** The stop reasons of a message that closes a turn. */
export const NORMAL_ENDS: ReadonlySet<string> = new Set(["stop", "length"]);

export type SubagentUsage = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number;
  readonly turns: number;
  readonly contextTokens: number | undefined;
};

/** The run's first model ended in an error and the backup carried on from there. */
export type SubagentFailover = {
  readonly from: string;
  readonly reason: string;
};

export type SubagentSnapshot = {
  readonly sessionId: string | undefined;
  readonly usage: SubagentUsage;
  readonly stopReason: string | undefined;
  readonly errorMessage: string | undefined;
  readonly model: string | undefined;
  readonly contextWindow: number | undefined;
  readonly failover?: SubagentFailover;
};

/** `returnedOutput` is what the parent reads: each turn's closing message, capped. `fullOutput` is every message. */
export type SubagentDetails = SubagentSnapshot & {
  readonly returnedOutput: string;
  readonly fullOutput: string;
  readonly outputTruncated: boolean;
  readonly omittedBytes: number;
};

export type ToolTrace = {
  readonly title: string;
  readonly state: "running" | "done" | "error";
};

export type SubagentSession = {
  readonly sessionId?: string;
  readonly subscribe: (
    listener: (event: AgentSessionEvent) => void
  ) => () => void;
  readonly prompt: (prompt: string) => Promise<void>;
  readonly steer: (message: string) => Promise<unknown>;
  /** Later turns run on `model`; the transcript so far stays. */
  readonly switchModel: (
    model: Model<Api>,
    thinkingLevel: ThinkingLevel | undefined
  ) => Promise<void>;
  readonly abort: () => Promise<void>;
  readonly dispose: () => void;
  /** Set when the child can run background jobs. */
  readonly jobs?: {
    /** False when nothing was left to wait for; otherwise waits until nothing is, or `signal` aborts. */
    readonly settle: (signal: AbortSignal) => Promise<boolean>;
    /** Stops the jobs still running and drops their results. */
    readonly close: () => Promise<void>;
  };
};

/** What a child needs from its parent, read once. */
export type SubagentParent = {
  readonly cwd: string;
  readonly model: Model<Api> | undefined;
  readonly sessionId: string | undefined;
};

export type SubagentSessionSpec = {
  readonly activeToolNames?: readonly string[];
  /** Unset falls back to pi's settings, not the parent's level. */
  readonly thinkingLevel?: ThinkingLevel;
  /** Names the child's log file. */
  readonly callId?: string;
  /** The parent's registry: the child's bash detaches into it. Omit for synchronous bash. */
  readonly jobs?: Jobs;
  readonly notify?: Notify;
};

export type CreateSubagentSession = (
  parent: SubagentParent,
  spec: SubagentSessionSpec
) => Promise<SubagentSession>;

export type SubagentRun = SubagentSessionSpec & {
  readonly signal?: AbortSignal;
  readonly onUpdate?: AgentToolUpdateCallback<SubagentDetails>;
  /** Fires at each boundary that can change usage or the child's log, never per streamed token; builds nothing. */
  readonly onChange?: () => void;
  readonly createSession?: CreateSubagentSession;
  /** A run that ends in an error continues once on this model, transcript and all. */
  readonly backup?: Model<Api>;
};

/** A child started without awaiting it. `result` rejects like `runSubagent`. */
export type SubagentChild = {
  readonly capture: SubagentEventCapture;
  readonly waitingForReply: () => boolean;
  readonly result: Promise<AgentToolResult<SubagentDetails>>;
  readonly steer: (message: string) => Promise<void>;
  /** Aborts the child and resolves once `result` has settled. */
  readonly stop: () => Promise<void>;
};

/** The parent's tools, less the ones a child can't have, plus `notify` for jobs and `sleep` for eligible models. */
export function childToolNames(
  activeToolNames: readonly string[],
  notify?: Notify
): readonly string[] {
  return [
    ...new Set([
      ...activeToolNames.filter((name) => name !== SUBAGENT_TOOL_NAME),
      Sleep.TOOL,
      ...(notify ? [Notify.TOOL] : []),
    ]),
  ];
}

// The child inherits no registrations; without these its `tools` allowlist drops every pim tool.
// Leaving out `subagent` is the recursion ban: a child cannot call a tool it never registered.
export function childLoaderOptions(
  cwd: string,
  jobs?: Jobs,
  notify?: Notify
): {
  readonly cwd: string;
  readonly agentDir: string;
  readonly extensionFactories: InlineExtension[];
} {
  const extensionFactories = CoreExtensions.gated(
    undefined,
    jobs === undefined ? {} : { jobs }
  ).filter(({ name }) => name !== SUBAGENT_EXTENSION);
  if (notify) {
    extensionFactories.push({
      name: Notify.TOOL,
      factory: (pi) => notify.register(pi),
    });
  }
  return { cwd, agentDir: getAgentDir(), extensionFactories };
}

export function subagentParent(
  ctx: ExtensionContext,
  model: Model<Api> | undefined
): SubagentParent {
  return {
    cwd: ctx.cwd,
    model,
    sessionId: ctx.sessionManager.getSessionId(),
  };
}

async function createSdkSubagentSession(
  parent: SubagentParent,
  spec: SubagentSessionSpec = {}
): Promise<SubagentSession> {
  const eventBus = createEventBus();
  const loader = new DefaultResourceLoader({
    ...childLoaderOptions(parent.cwd, spec.jobs, spec.notify),
    eventBus,
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: parent.cwd,
    agentDir: getAgentDir(),
    model: parent.model,
    thinkingLevel: spec.thinkingLevel,
    sessionManager: await childSessionManager(parent, spec.callId),
    resourceLoader: loader,
    tools: spec.activeToolNames
      ? [...childToolNames(spec.activeToolNames, spec.notify)]
      : undefined,
  });

  return childSession(session, eventBus, spec.jobs);
}

/** Steering goes straight to the child's agent, so a message that looks like a command or template stays text. */
export function childSession(
  session: AgentSession,
  eventBus: EventBus,
  jobs?: Jobs
): SubagentSession {
  const childJobs =
    jobs === undefined ? undefined : new ChildJobs(jobs, session);
  const steers = new WeakSet<UserMessage>();
  const hasSteer = () =>
    session.agent
      .peekQueuedMessages()
      .some((message) => message.role === "user" && steers.has(message));
  return {
    sessionId: session.sessionId,
    subscribe: (listener) => session.subscribe(listener),
    prompt: (prompt) => session.prompt(prompt),
    steer: async (message) => {
      if (childJobs?.steer(message)) {
        return;
      }
      const input: UserMessage = {
        role: "user",
        content: [{ type: "text", text: message }],
        timestamp: Date.now(),
      };
      steers.add(input);
      session.agent.steer(input);
      Sleep.notifySteer(eventBus, hasSteer);
    },
    switchModel: async (model, thinkingLevel) => {
      await session.setModel(model);
      if (thinkingLevel !== undefined) {
        session.setThinkingLevel(thinkingLevel);
      }
    },
    abort: () => session.abort(),
    dispose: () => session.dispose(),
    ...(childJobs === undefined
      ? {}
      : {
          jobs: {
            settle: (signal) => childJobs.settle(signal),
            close: () => childJobs.close(),
          },
        }),
  };
}

// `open`, not `create`, so the log path is derived from the parent session id and call id.
async function childSessionManager(
  parent: SubagentParent,
  callId: string | undefined
): Promise<SessionManager> {
  const path =
    callId && parent.sessionId
      ? await SubagentLogs.create(parent.sessionId, callId)
      : null;
  return path === null
    ? SessionManager.inMemory(parent.cwd)
    : SessionManager.open(path, undefined, parent.cwd);
}

export async function runSubagent(
  prompt: string,
  parent: SubagentParent,
  run: SubagentRun = {}
): Promise<AgentToolResult<SubagentDetails>> {
  return await startSubagent(prompt, parent, run).result;
}

export function startSubagent(
  prompt: string,
  parent: SubagentParent,
  run: SubagentRun = {}
): SubagentChild {
  const capture = new SubagentEventCapture(run.onUpdate, {
    ...(run.jobs === undefined ? {} : { jobs: run.jobs }),
    ...(run.onChange === undefined ? {} : { onChange: run.onChange }),
    contextWindow: parent.model?.contextWindow,
    model: parent.model?.id,
    cwd: parent.cwd,
  });
  const stopper = new AbortController();
  const signal =
    run.signal === undefined
      ? stopper.signal
      : AbortSignal.any([run.signal, stopper.signal]);
  const started = Promise.withResolvers<SubagentSession | undefined>();
  const result = drive(prompt, parent, run, { capture, signal, started });
  const settled = result.then(
    () => undefined,
    () => undefined
  );

  return {
    capture,
    result,
    waitingForReply: () => run.notify?.waiting ?? false,
    steer: async (message) => {
      if (run.notify?.reply(message)) {
        return;
      }
      const session = await started.promise;
      if (session === undefined) {
        throw new Error("the subagent never started, so it cannot be steered");
      }
      await session.steer(
        run.notify === undefined ? message : ParentMessage.of(message)
      );
    },
    stop: async () => {
      stopper.abort();
      await settled;
    },
  };
}

async function drive(
  prompt: string,
  parent: SubagentParent,
  run: SubagentRun,
  live: {
    readonly capture: SubagentEventCapture;
    readonly signal: AbortSignal;
    readonly started: PromiseWithResolvers<SubagentSession | undefined>;
  }
): Promise<AgentToolResult<SubagentDetails>> {
  const { capture, signal, started } = live;
  const createSession = run.createSession ?? createSdkSubagentSession;
  let session: SubagentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeJobs: (() => void) | undefined;
  let thrown: unknown;
  let backupRefused: string | undefined;
  let abortRequested = false;
  let abortPromise: Promise<void> | undefined;

  const abort = () => session?.abort().catch(() => {});

  const onAbort = () => {
    abortRequested = true;
    unsubscribeJobs?.();
    unsubscribeJobs = undefined;
    run.notify?.cancel();
    abortPromise = abort();
  };

  try {
    session = await createSession(parent, {
      activeToolNames: run.activeToolNames,
      thinkingLevel: run.thinkingLevel,
      callId: run.callId,
      ...(run.jobs === undefined ? {} : { jobs: run.jobs }),
      ...(run.notify === undefined ? {} : { notify: run.notify }),
    });
    started.resolve(session);
    capture.noteSessionId(session.sessionId);
    unsubscribe = session.subscribe((event) => {
      // Pi is still idle during input and auth checks, so an earlier abort can miss this run.
      if (event.type === "agent_start" && abortRequested) {
        abortPromise = abort();
      }
      capture.handle(event);
    });
    if (session.sessionId !== undefined && run.onChange) {
      unsubscribeJobs = run.jobs?.subscribe(session.sessionId, run.onChange);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      abortRequested = true;
      throw new Error("subagent aborted before start");
    }
    await session.prompt(prompt);
    // A turn that ends with jobs running is not the end of the run: their results wake the child.
    while (!abortRequested) {
      backupRefused =
        (await failOver(session, run, capture, signal)) ?? backupRefused;
      if (abortRequested || !(await session.jobs?.settle(signal))) {
        break;
      }
    }
    if (abortRequested && capture.snapshot().stopReason !== "aborted") {
      capture.markAborted();
    }
  } catch (err) {
    thrown = err;
  } finally {
    started.resolve(undefined);
    signal.removeEventListener("abort", onAbort);
    unsubscribeJobs?.();
    await (abortPromise ?? abort());
    unsubscribe?.();
    await session?.jobs?.close();
    session?.dispose();
    capture.dispose();
  }

  const snapshot = capture.snapshot();
  if (thrown !== undefined) {
    throw makeFailureError(
      Errors.describe(thrown),
      undefined,
      capture.narration()
    );
  }
  if (snapshot.stopReason === "error" || snapshot.stopReason === "aborted") {
    throw makeFailureError(
      snapshot.stopReason,
      snapshot.errorMessage,
      capture.narration(),
      [failoverNote(snapshot), backupRefused]
    );
  }

  const details = capture.details();
  const text = [
    details.returnedOutput || "[subagent tool: completed with no text output.]",
    failoverNote(details),
  ]
    .filter((part) => part !== undefined)
    .join("\n\n");
  return {
    content: [{ type: "text", text }],
    details,
  };
}

/**
 * A run that ended in an error continues on `backup` in the same session: the work it already did
 * is real, so starting over would redo or trip over it. pi-ai never replays an errored message, nor
 * another model's thinking, so the backup sees the prompt, text and tool calls up to the failure.
 * Returns why the backup could not take over.
 */
async function failOver(
  session: SubagentSession,
  run: SubagentRun,
  capture: SubagentEventCapture,
  signal: AbortSignal
): Promise<string | undefined> {
  const { backup } = run;
  const { stopReason, errorMessage, model } = capture.snapshot();
  if (backup === undefined || stopReason !== "error" || model === backup.id) {
    return undefined;
  }
  try {
    await session.switchModel(backup, run.thinkingLevel);
  } catch (err) {
    return `[subagent: backup ${backup.id} could not take over: ${Errors.describe(err)}]`;
  }
  // A stop that lands while switching would otherwise not reach the run started below.
  if (signal.aborted) {
    return undefined;
  }
  const from = model ?? "the first model";
  capture.failOver({ from, reason: errorMessage ?? "error" }, backup);
  // pi starts a turn only from a user message. Who failed and why is for the parent, not the backup.
  await session.prompt("Continue the task.");
  return undefined;
}

function failoverNote(snapshot: SubagentSnapshot): string | undefined {
  const failover = snapshot.failover;
  return failover === undefined
    ? undefined
    : `[subagent: ${failover.from} failed (${failover.reason}); backup ${snapshot.model ?? "model"} continued the run.]`;
}

function preview(text: string, bytes: number): string {
  const { body, truncated } = OutputBudget.truncateUtf8(
    JobLine.oneLine(text),
    bytes
  );
  return truncated ? `${body}…` : body;
}

export class SubagentEventCapture {
  public readonly now: () => number;
  private readonly entries: string[] = [];
  private readonly replies: string[] = [];
  private pendingText = "";
  private updateTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly usage: MutableUsage = emptyUsage();
  private stopReason: string | undefined;
  private errorMessage: string | undefined;
  private model: string | undefined;
  private contextWindow: number | undefined;
  private failover: SubagentFailover | undefined;
  private sessionId: string | undefined;
  private phaseSince: number;
  private idle = false;
  private readonly active = new Map<
    string,
    NonNullable<JobUsage["activity"]>
  >();
  private readonly traces: {
    readonly id: string;
    readonly title: string;
    state: ToolTrace["state"];
  }[] = [];

  public constructor(
    private readonly onUpdate?: AgentToolUpdateCallback<SubagentDetails>,
    private readonly options: {
      readonly jobs?: Jobs;
      readonly onChange?: () => void;
      readonly contextWindow?: number;
      readonly model?: string;
      readonly cwd?: string;
    } = {}
  ) {
    this.now = options.jobs?.now ?? Date.now;
    this.phaseSince = this.now();
    this.model = options.model;
    this.contextWindow = options.contextWindow;
  }

  public handle(event: AgentSessionEvent): void {
    if (event.type === "agent_end" && !event.willRetry) {
      this.idle = true;
      this.phaseSince = this.now();
      this.options.onChange?.();
      return;
    }
    if (event.type === "agent_start" && this.idle) {
      this.idle = false;
      this.phaseSince = this.now();
      this.options.onChange?.();
      return;
    }

    if (event.type === "message_update" && event.message.role === "assistant") {
      this.pendingText = MessageText.textOf(event.message.content);
      this.scheduleUpdate();
      return;
    }

    if (event.type === "message_end") {
      if (event.message.role === "assistant") {
        this.commitText(
          MessageText.textOf(event.message.content),
          NORMAL_ENDS.has(event.message.stopReason)
        );
        addUsage(this.usage, event.message.usage);
        this.usage.turns += 1;
        this.stopReason = event.message.stopReason;
        this.errorMessage = event.message.errorMessage;
        this.model = event.message.model;
        this.emitUpdate();
      }
      this.options.onChange?.();
      return;
    }

    if (event.type === "tool_execution_start") {
      this.idle = false;
      this.active.set(event.toolCallId, {
        label:
          event.toolName === Sleep.TOOL
            ? "sleeping"
            : `running ${preview(event.toolName.toLowerCase(), 48)}`,
        since: this.now(),
      });
      const title = toolTitle(event.toolName, event.args, this.options.cwd);
      this.traces.push({ id: event.toolCallId, title, state: "running" });
      this.traces.splice(0, Math.max(0, this.traces.length - RECENT_TOOLS));
      this.changed();
      return;
    }

    if (event.type === "tool_execution_end") {
      if (this.active.delete(event.toolCallId) && this.active.size === 0) {
        this.phaseSince = this.now();
      }
      const trace = this.traces.find((t) => t.id === event.toolCallId);
      if (trace !== undefined) {
        trace.state = event.isError ? "error" : "done";
      }
      this.changed();
    }
  }

  /** Read ownership live even when no one is subscribed to the parent's job list. */
  public execution(): Pick<JobUsage, "activity" | "background"> {
    const jobs =
      this.sessionId === undefined
        ? []
        : (this.options.jobs?.list(this.sessionId, "bash") ?? []);
    const tool = this.active.values().next().value;
    let label = "thinking";
    if (this.idle && jobs.length > 0) {
      const target =
        jobs.length === 1 ? jobs[0]!.handle : `${jobs.length} jobs`;
      label = `waiting on ${target}`;
    }
    const activity = tool ?? { label, since: this.phaseSince };
    if (jobs.length === 0) {
      return { activity };
    }
    const background = jobs.map(({ handle, title, startedAt }) => ({
      handle,
      title: preview(title, 120),
      startedAt,
    }));
    return { activity, background };
  }

  public noteSessionId(sessionId: string | undefined): void {
    this.sessionId = sessionId;
  }

  public failOver(failover: SubagentFailover, backup: Model<Api>): void {
    this.failover = failover;
    this.model = backup.id;
    this.contextWindow = backup.contextWindow;
    this.changed();
  }

  public markAborted(): void {
    this.stopReason = "aborted";
    this.changed();
  }

  public dispose(): void {
    this.cancelPending();
  }

  public snapshot(): SubagentSnapshot {
    return {
      sessionId: this.sessionId,
      usage: { ...this.usage },
      stopReason: this.stopReason,
      errorMessage: this.errorMessage,
      model: this.model,
      contextWindow: this.contextWindow,
      ...(this.failover === undefined ? {} : { failover: this.failover }),
    };
  }

  /** Oldest first, at most the last ten. */
  public recentTools(): readonly ToolTrace[] {
    return this.traces.map(({ title, state }) => ({ title, state }));
  }

  /** Each assistant message so far, oldest first, including one still streaming. */
  public messages(): readonly string[] {
    return this.pendingText === ""
      ? [...this.entries]
      : [...this.entries, this.pendingText];
  }

  /** All assistant messages so far, including one still streaming. */
  public narration(): string {
    return this.messages().join("\n\n");
  }

  public details(): SubagentDetails {
    const cap = applyOutputCap(this.answer().join("\n\n"));
    return {
      ...this.snapshot(),
      returnedOutput: cap.text,
      fullOutput: this.narration(),
      outputTruncated: cap.truncated,
      omittedBytes: cap.omittedBytes,
    };
  }

  /** A child woken after its report closes a later turn with a short note, so the last message alone can miss the report. */
  private answer(): readonly string[] {
    const replies =
      this.pendingText === ""
        ? this.replies
        : [...this.replies, this.pendingText];
    return replies.length > 0 ? replies : this.entries.slice(-1);
  }

  private commitText(text: string, closesTurn: boolean): void {
    this.pendingText = "";
    if (text === "") {
      return;
    }
    this.entries.push(text);
    if (closesTurn) {
      this.replies.push(text);
    }
  }

  private scheduleUpdate(): void {
    if (this.onUpdate === undefined || this.updateTimer !== undefined) {
      return;
    }
    this.updateTimer = setTimeout(() => {
      this.updateTimer = undefined;
      this.emitUpdate();
    }, UPDATE_INTERVAL_MS);
  }

  private cancelPending(): void {
    if (this.updateTimer !== undefined) {
      clearTimeout(this.updateTimer);
      this.updateTimer = undefined;
    }
  }

  private changed(): void {
    this.emitUpdate();
    this.options.onChange?.();
  }

  private emitUpdate(): void {
    this.cancelPending();
    if (!this.onUpdate) {
      return;
    }
    const details = this.details();
    this.onUpdate({
      content: [{ type: "text", text: formatTopLine(details) }],
      details,
    });
  }
}

function toolTitle(
  name: string,
  args: unknown,
  cwd: string | undefined
): string {
  return PlainPainter.toolTitle(
    Tools.viewOf({ name, args, isPartial: true, cwd: cwd ?? "" })
  );
}

type MutableUsage = { -readonly [K in keyof SubagentUsage]: SubagentUsage[K] };

export type OutputCapResult = {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedBytes: number;
};

export function applyOutputCap(
  text: string,
  capBytes = PER_TASK_OUTPUT_CAP
): OutputCapResult {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= capBytes) {
    return { text, truncated: false, omittedBytes: 0 };
  }

  const buffer = new Uint8Array(capBytes);
  const { read, written } = new TextEncoder().encodeInto(text, buffer);
  const out = text.slice(0, read);
  const omittedBytes = totalBytes - written;
  return {
    text: `${out}\n[subagent: output truncated, ${omittedBytes} bytes omitted; full output preserved in tool details.]`,
    truncated: true,
    omittedBytes,
  };
}

function makeFailureError(
  reason: string,
  errorMessage: string | undefined,
  partialOutput: string,
  notes: readonly (string | undefined)[] = []
): Error {
  const capped = applyOutputCap(partialOutput);
  return new Error(
    `Subagent failed: ${reason}. Error: ${errorMessage ?? "none"}.\n` +
      notes
        .flatMap((note) => (note === undefined ? [] : [`${note}\n`]))
        .join("") +
      `Partial output before failure:\n${capped.text}`
  );
}

function emptyUsage(): MutableUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 0,
    contextTokens: undefined,
  };
}

function addUsage(target: MutableUsage, usage: Usage): void {
  target.input += usage.input;
  target.output += usage.output;
  target.cacheRead += usage.cacheRead;
  target.cacheWrite += usage.cacheWrite;
  target.cost += usage.cost.total;
  target.contextTokens = usage.totalTokens || target.contextTokens;
}
