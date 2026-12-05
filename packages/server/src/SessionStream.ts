import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

import { Attachments } from "#core/attachments/Attachments";
import { BashJob, type BashJobLogs } from "#core/extensions/bash/BashJob";
import { PickerService } from "#core/picker/PickerService";
import { MessageText } from "#core/session/MessageText";
import type { LeaseState, SessionHost } from "#core/session/SessionHost";
import { SessionLease, type LeaseRecord } from "#core/session/SessionLease";
import type { SessionUi, UiAsk } from "#core/session/SessionUi";
import { FileWatch } from "#core/shared/FileWatch";
import { GitMonitor } from "#core/shared/GitMonitor";
import { Tools } from "#core/shared/Tools";
import type { NoticeSeverity, ToolView } from "#core/view/ViewBlock";
import type { Command } from "#protocol/Command";
import type {
  EphemeralEvent,
  QueuedView,
  ServerEvent,
  StreamEvent,
  SubagentChildView,
} from "#protocol/ServerEvent";
import { attachmentView } from "./AttachmentEndpoint";
import { SessionProjection, type TranscriptPage } from "./SessionProjection";
import { SubagentChild } from "./SubagentChild";

export type StreamListener = (event: ServerEvent) => void;

export type UiAnswer = Omit<
  Extract<Command, { readonly type: "ui_response" }>,
  "id" | "type" | "sessionId" | "requestId"
>;

type PendingRequest = {
  /** Re-sent to clients that attach while it is pending. */
  readonly asked: Extract<EphemeralEvent, { readonly type: "ui_request" }>;
  /** Only the first call has any effect. */
  readonly settle: (answer: UiAnswer | undefined, because?: string) => void;
  readonly expiry: ReturnType<typeof setTimeout>;
  grace: ReturnType<typeof setTimeout> | undefined;
};

type LiveTool = {
  readonly callId: string;
  readonly name: string;
  args: unknown;
  view: ToolView;
  linked: { readonly child?: SubagentChildView };
  /** The bash job the call detached into. */
  bashJob?: string;
  /** False while the model is still writing the call, and while it waits its turn to run. */
  started: boolean;
  isError: boolean;
  done: boolean;
  durationMs: number | undefined;
  /** When `view` was last sent, to pace a call the model is still writing. */
  viewedAt: number;
};

type StreamedCall = {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
};

type LiveMessage = {
  readonly messageId: string;
  text: string;
  thinking: string;
  ended: boolean;
  retired: boolean;
  readonly tools: LiveTool[];
};

export type SessionStreamDeps = {
  /** File watch poll interval. Defaults to 1s. */
  readonly pollMs?: number;
  /** Shared across sessions in the same directory. */
  readonly git?: GitMonitor;
  /** Whether any session working in or around this cwd is mid-turn or running subagents, this one included. */
  readonly repoBusy?: () => boolean;
  readonly requestCeilingMs?: number;
  readonly detachGraceMs?: number;
};

/** Max wait for a dialog answer; a shorter `opts.timeout` wins. */
const REQUEST_CEILING_MS = 180_000;

/** How long a pending dialog survives its last client detaching (reloads, reconnects). */
const DETACH_GRACE_MS = 15_000;

/** How often a call the model is still writing gets a fresh view; each one restates the whole view. */
const STREAM_VIEW_MS = 200;

function queuedView(queued: readonly string[]): QueuedView | undefined {
  if (queued.length === 0) {
    return undefined;
  }
  const { text, files } = Attachments.parse(queued.join("\n\n"));
  return files.length === 0
    ? { text }
    : { text, attachments: files.map(attachmentView) };
}

function sameLease(a: LeaseState, b: LeaseState): boolean {
  return (
    a.writable === b.writable &&
    a.heldBy?.pid === b.heldBy?.pid &&
    a.heldBy?.frontend === b.heldBy?.frontend
  );
}

/** One session's live state, shared by every attached client; keeps running with none. */
export class SessionStream implements SessionUi {
  public readonly sessionId: string;
  public readonly host: SessionHost;
  public readonly picker: PickerService;
  public readonly sessionPath: string;
  private readonly projection: SessionProjection;
  private readonly listeners = new Set<StreamListener>();
  private readonly observers = new Set<StreamListener>();
  private readonly pollMs: number | undefined;
  private readonly git: GitMonitor;
  private readonly repoBusy: (() => boolean) | undefined;
  private readonly requestCeilingMs: number;
  private readonly detachGraceMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private liveTurn: LiveMessage[] = [];
  private unsubscribe: (() => void) | undefined;
  private unsubscribeLease: (() => void) | undefined;
  private unsubscribeForeign: (() => void) | undefined;
  private unsubscribeJobs: (() => void) | undefined;
  private unwatch: (() => void) | undefined;
  private holder: LeaseRecord | undefined;
  private lease: LeaseState = { writable: true };
  private draining: Promise<void> = Promise.resolve();
  private drainQueued = false;
  private sentSeq = 0;
  private liveMessageId = 0;
  private uiSeq = 0;
  private readonly dispatching: string[] = [];
  private turnStartedAt = 0;
  private interrupted = false;
  private gitCwd: string | undefined;
  private gitStop: (() => void) | undefined;
  private gitBranch: string | null = null;

  public constructor(
    sessionId: string,
    host: SessionHost,
    sessionPath: string,
    deps: SessionStreamDeps = {}
  ) {
    this.sessionId = sessionId;
    this.host = host;
    this.sessionPath = sessionPath;
    this.pollMs = deps.pollMs;
    this.git = deps.git ?? new GitMonitor();
    this.repoBusy = deps.repoBusy;
    this.requestCeilingMs = deps.requestCeilingMs ?? REQUEST_CEILING_MS;
    this.detachGraceMs = deps.detachGraceMs ?? DETACH_GRACE_MS;
    this.projection = new SessionProjection(
      sessionPath,
      () => host.cwd,
      sessionId
    );
    this.picker = new PickerService({
      cwd: () => host.cwd,
      agentDir: host.agentDir,
      agent: () => host.agentSession,
    });
  }

  /** Subscribes to the host, not the agent, which is replaced on rehydrate. */
  public start(): void {
    this.unsubscribe ??= this.host.subscribe((event) => {
      this.onAgentEvent(event);
    });
    this.unsubscribeLease ??= this.host.onLeaseChange(() => {
      void this.pushLease();
    });
    this.unsubscribeForeign ??= this.host.onForeignWrite(() => {
      this.push({
        type: "error",
        message:
          "Another process is writing this session; its history may be inconsistent.",
      });
    });
    this.unsubscribeJobs ??= this.host.onJobsChange(() => {
      this.emit(this.jobsState());
    });
  }

  /** Watches the lease and session file while a client is reading, to pick up other processes' turns. */
  public watchFiles(active: boolean): void {
    if (active === (this.unwatch !== undefined)) {
      return;
    }
    if (!active) {
      this.unwatch?.();
      this.unwatch = undefined;
      this.watchGit();
      return;
    }
    const stops = [
      SessionLease.watch(this.sessionPath, () => {
        void this.pushLease();
      }),
      FileWatch.file(
        this.sessionPath,
        () => {
          this.scheduleDrain();
        },
        this.pollMs
      ),
    ];
    this.unwatch = (): void => {
      for (const stop of stops) {
        stop();
      }
    };
    this.watchGit();
  }

  /** Re-reads git after the cwd changes. */
  public async syncGit(): Promise<void> {
    await this.git.refresh(this.host.cwd);
    this.watchGit();
    this.emit(this.sessionState());
  }

  public async refreshGit(fetch: boolean): Promise<void> {
    await this.git.refresh(this.host.cwd, { fetch });
  }

  private watchGit(): void {
    const wanted = this.unwatch === undefined ? undefined : this.host.cwd;
    if (wanted === this.gitCwd) {
      return;
    }
    this.gitStop?.();
    this.gitStop = undefined;
    this.gitCwd = wanted;
    if (wanted === undefined) {
      return;
    }
    this.gitBranch = this.git.stateOf(wanted).branch;
    this.gitStop = this.git.watch(wanted, (state) => {
      // A branch switch stales file pickers; the first reading is not a switch.
      const moved = this.gitBranch !== null && state.branch !== this.gitBranch;
      this.gitBranch = state.branch;
      if (moved) {
        this.invalidatePickers("files");
      }
      this.emit(this.sessionState());
    });
  }

  /** Projects and broadcasts new entries; returns the head. */
  public async refresh(): Promise<number> {
    await this.flushDurable();
    return this.head;
  }

  public get head(): number {
    return this.projection.head;
  }

  public cutBefore(through: number): number {
    return this.projection.cutBefore(through);
  }

  public page(through: number): TranscriptPage {
    return this.projection.page(through);
  }

  public subscribe(listener: StreamListener): () => void {
    this.listeners.add(listener);
    this.holdRequests();
    return () => {
      this.listeners.delete(listener);
      this.holdRequests();
    };
  }

  /** Like `subscribe`, but does not count as an attached client. */
  public observe(listener: StreamListener): () => void {
    this.observers.add(listener);
    return () => {
      this.observers.delete(listener);
    };
  }

  /** Tags notices and requests raised during `run` with `command`. Nests; the innermost wins. */
  public async dispatch<T>(command: string, run: () => Promise<T>): Promise<T> {
    this.dispatching.push(command);
    try {
      return await run();
    } finally {
      this.dispatching.pop();
    }
  }

  /** Dropped when nobody is attached. */
  public notify(text: string, severity: NoticeSeverity): void {
    this.emit({
      type: "ui_notice",
      id: this.nextUiId("notice"),
      severity,
      text,
      ...this.asked(),
    });
  }

  private asked(): { readonly command?: string } {
    const command = this.dispatching.at(-1);
    return command === undefined ? {} : { command };
  }

  public async select(
    title: string,
    options: readonly string[],
    opts?: UiAsk
  ): Promise<string | undefined> {
    return (
      await this.ask({ method: "select", title, options: [...options] }, opts)
    )?.value;
  }

  public async confirm(
    title: string,
    message: string,
    opts?: UiAsk
  ): Promise<boolean> {
    return (
      (await this.ask({ method: "confirm", title, message }, opts))
        ?.confirmed === true
    );
  }

  public async input(
    title: string,
    placeholder?: string,
    opts?: UiAsk
  ): Promise<string | undefined> {
    return (
      await this.ask(
        {
          method: "input",
          title,
          ...(placeholder === undefined ? {} : { placeholder }),
        },
        opts
      )
    )?.value;
  }

  /** False when the request is unknown or already settled. */
  public answer(requestId: string, answer: UiAnswer): boolean {
    const request = this.pending.get(requestId);
    if (request === undefined) {
      return false;
    }
    request.settle(answer);
    return true;
  }

  /** Undefined when cancelled, timed out, or nobody is attached. */
  private ask(
    request: Omit<
      Extract<ServerEvent, { readonly type: "ui_request" }>,
      "type" | "requestId" | "command"
    >,
    opts: UiAsk | undefined
  ): Promise<UiAnswer | undefined> {
    if (this.listeners.size === 0) {
      this.answered(request.title, "nobody was attached");
      return Promise.resolve(undefined);
    }
    const requestId = this.nextUiId("request");
    const waitMs = Math.min(this.requestCeilingMs, opts?.timeout ?? Infinity);
    const asked = {
      ...request,
      ...this.asked(),
      type: "ui_request",
      requestId,
    } as const;
    return new Promise<UiAnswer | undefined>((resolve) => {
      const settle = (answer: UiAnswer | undefined, because?: string): void => {
        const entry = this.pending.get(requestId);
        if (entry === undefined) {
          return;
        }
        this.pending.delete(requestId);
        clearTimeout(entry.expiry);
        clearTimeout(entry.grace);
        opts?.signal?.removeEventListener("abort", abort);
        this.emit({ type: "ui_request_done", requestId });
        if (because !== undefined) {
          this.answered(asked.title, because);
        }
        resolve(answer?.cancelled === true ? undefined : answer);
      };
      const abort = (): void => {
        settle(undefined, "the extension withdrew it");
      };
      this.pending.set(requestId, {
        asked,
        settle,
        expiry: setTimeout(() => {
          settle(undefined, "it timed out");
        }, waitMs),
        grace: undefined,
      });
      opts?.signal?.addEventListener("abort", abort, { once: true });
      this.emit(asked);
      // `abort` listeners don't fire for an already-aborted signal.
      if (opts?.signal?.aborted === true) {
        abort();
      }
    });
  }

  private answered(title: string, why: string): void {
    this.notify(`Answered “${title}” for you: ${why}.`, "warn");
  }

  /** Starts the detach grace when the last client leaves; cancels it when one returns. */
  private holdRequests(): void {
    const detached = this.listeners.size === 0;
    for (const [requestId, request] of this.pending) {
      if (!detached) {
        clearTimeout(request.grace);
        request.grace = undefined;
        continue;
      }
      request.grace ??= setTimeout(() => {
        this.pending.get(requestId)?.settle(undefined, "everyone had left");
      }, this.detachGraceMs);
    }
  }

  private nextUiId(kind: "notice" | "request"): string {
    this.uiSeq += 1;
    return `${this.sessionId}:${kind}:${this.uiSeq}`;
  }

  /** A detached bash call's logs, as this session recorded them. */
  public async bashJobLogs(jobId: string): Promise<BashJobLogs | undefined> {
    await this.projection.drain();
    return this.projection.bashJobLogs(jobId);
  }

  public isSubagentRunning(callId: string): boolean {
    const tool = this.findTool(callId);
    return (
      (tool?.name === "subagent" && tool.started && !tool.done) ||
      this.host.jobs.some((job) => job.id === callId && job.kind === "subagent")
    );
  }

  /** The durable tail after `fromSeq`, then the in-flight turn coalesced, then state. */
  public async replay(fromSeq: number): Promise<readonly StreamEvent[]> {
    await this.prepareReplay();
    return this.snapshot(fromSeq);
  }

  public async prepareReplay(): Promise<void> {
    await Promise.all([this.refresh(), this.readLease()]);
  }

  public snapshot(fromSeq: number): readonly StreamEvent[] {
    return [...this.projection.since(fromSeq), ...this.inFlight()];
  }

  private inFlight(): readonly StreamEvent[] {
    const events: StreamEvent[] = [];
    for (const message of this.liveTurn) {
      const { messageId } = message;
      events.push({ type: "message_start", role: "assistant", messageId });
      if (message.thinking) {
        events.push({
          type: "thinking_delta",
          messageId,
          delta: message.thinking,
        });
      }
      if (message.text) {
        events.push({ type: "text_delta", messageId, delta: message.text });
      }
      for (const tool of message.tools) {
        events.push({
          type: "tool_call",
          callId: tool.callId,
          name: tool.name,
          messageId,
          view: tool.view,
          ...tool.linked,
        });
        if (tool.done) {
          events.push({
            type: "tool_end",
            callId: tool.callId,
            view: tool.view,
            isError: tool.isError,
            durationMs: tool.durationMs,
            ...tool.linked,
            ...(tool.bashJob === undefined ? {} : { bashJob: tool.bashJob }),
          });
        }
      }
    }
    for (const request of this.pending.values()) {
      events.push(request.asked);
    }
    events.push(this.jobsState(), this.sessionState());
    return events;
  }

  public push(event: ServerEvent): void {
    this.emit(event);
  }

  public invalidatePickers(scope: "files" | "commands" | "all"): void {
    this.picker.invalidate();
    this.emit({ type: "picker_invalidate", scope, cwd: this.host.cwd });
  }

  public sessionState(): EphemeralEvent {
    const tps = this.host.tps;
    const usage = this.host.usage();
    const cwd = this.host.cwd;
    const { branch, dirtyCount, ahead, behind, revision } =
      this.git.stateOf(cwd);
    const modelLabel = this.host.currentModelLabel;
    const queued = queuedView(this.host.queued);
    const turnElapsedMs =
      this.host.status === "idle" || this.turnStartedAt === 0
        ? undefined
        : Date.now() - this.turnStartedAt;
    return {
      type: "session_state",
      cwd,
      model: this.host.currentModelId ?? "",
      ...(modelLabel === undefined ? {} : { modelLabel }),
      thinking: this.host.currentThinkingLevel,
      subagent: this.host.subagentChoice,
      cost: this.host.settings.cumulativeCost ?? 0,
      status: this.host.status,
      ...this.leaseState(),
      ...(this.repoBusy?.() === true ? { repoBusy: true } : {}),
      ...(tps === undefined ? {} : { tps }),
      ...(turnElapsedMs === undefined ? {} : { turnElapsedMs }),
      ...(this.interrupted ? { interrupted: true } : {}),
      ...(usage?.percent === null || usage === undefined
        ? {}
        : {
            contextPercent: usage.percent,
            contextWindow: usage.contextWindow,
          }),
      ...(branch === null
        ? {}
        : { branch, dirtyCount, ahead, behind, repoRevision: revision }),
      ...(queued === undefined ? {} : { queued }),
    };
  }

  private jobsState(): EphemeralEvent {
    return { type: "jobs", jobs: this.host.jobs };
  }

  /** The host only knows about its own blocked writes; the lease record covers an idle session under a foreign lease. */
  private leaseState(): LeaseState {
    const own = this.host.leaseState;
    if (!own.writable) {
      return own;
    }
    const holder = this.holder;
    // Our own turn: the lease exists because this process took it.
    if (
      holder === undefined ||
      (holder.pid === process.pid && holder.frontend === "daemon")
    ) {
      return { writable: true };
    }
    return {
      writable: false,
      heldBy: { frontend: holder.frontend, pid: holder.pid },
    };
  }

  /** Re-reads the holder; true when the visible lease state changed. */
  private async readLease(): Promise<boolean> {
    this.holder = (await SessionLease.holder(this.sessionPath))?.record;
    const next = this.leaseState();
    if (sameLease(this.lease, next)) {
      return false;
    }
    this.lease = next;
    return true;
  }

  private async pushLease(): Promise<void> {
    if (await this.readLease()) {
      this.emit(this.sessionState());
    }
  }

  public dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeLease?.();
    this.unsubscribeLease = undefined;
    this.unsubscribeForeign?.();
    this.unsubscribeForeign = undefined;
    this.unsubscribeJobs?.();
    this.unsubscribeJobs = undefined;
    this.watchFiles(false);
    // Safe: Map iteration tolerates deleting the current entry.
    for (const request of this.pending.values()) {
      request.settle(undefined, "the session stopped");
    }
    this.listeners.clear();
    this.observers.clear();
  }

  private onAgentEvent(event: AgentSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.turnStartedAt = Date.now();
        this.interrupted = false;
        this.liveTurn = [];
        this.emit(this.sessionState());
        return;
      case "message_start":
        if (event.message.role === "assistant") {
          this.startMessage();
          this.emit(this.sessionState());
        }
        return;
      case "message_update": {
        if (event.message.role !== "assistant") {
          return;
        }
        const message = this.currentMessage();
        const text = MessageText.textOf(event.message.content);
        const thinking = MessageText.textOf(event.message.content, "thinking");
        this.emitDelta(message, "thinking", thinking);
        this.emitDelta(message, "text", text);
        const streamed = event.assistantMessageEvent;
        if (
          streamed.type === "toolcall_start" ||
          streamed.type === "toolcall_delta" ||
          streamed.type === "toolcall_end"
        ) {
          const part = event.message.content[streamed.contentIndex];
          if (part?.type === "toolCall") {
            this.streamCall(message, part, streamed.type === "toolcall_end");
          }
        }
        return;
      }
      case "tool_execution_start": {
        const view = Tools.viewOf({
          name: event.toolName,
          args: event.args,
          isPartial: true,
          cwd: this.host.cwd,
        });
        const linked = this.linkOf(event, event.args, undefined, true);
        const streamed = this.findTool(event.toolCallId);
        if (streamed !== undefined) {
          streamed.args = event.args;
          streamed.view = view;
          streamed.linked = linked;
          streamed.started = true;
          this.emit({
            type: "tool_update",
            callId: event.toolCallId,
            view,
            ...linked,
          });
          this.emit(this.sessionState());
          return;
        }
        this.addTool(this.currentMessage(), {
          callId: event.toolCallId,
          name: event.toolName,
          args: event.args,
          view,
          linked,
          started: true,
        });
        this.emit(this.sessionState());
        return;
      }
      case "tool_execution_update": {
        const view = Tools.viewOf({
          name: event.toolName,
          args: event.args,
          result: event.partialResult,
          isPartial: true,
          cwd: this.host.cwd,
        });
        const linked = this.linkOf(
          event,
          event.args,
          event.partialResult?.details,
          true
        );
        const tool = this.findTool(event.toolCallId);
        if (tool) {
          tool.view = view;
          tool.linked = linked;
        }
        this.emit({
          type: "tool_update",
          callId: event.toolCallId,
          view,
          ...linked,
        });
        return;
      }
      case "tool_execution_end": {
        const tool = this.findTool(event.toolCallId);
        const view = Tools.viewOf({
          name: event.toolName,
          args: tool?.args,
          result: event.result,
          isError: event.isError,
          isPartial: false,
          cwd: this.host.cwd,
        });
        const linked = this.linkOf(
          event,
          tool?.args,
          event.result?.details,
          false
        );
        const bashJob =
          event.toolName === "bash"
            ? BashJob.fromSpawn(event.result?.details)?.jobId
            : undefined;
        if (tool) {
          tool.view = view;
          tool.linked = linked;
          tool.bashJob = bashJob;
          tool.isError = event.isError;
          tool.done = true;
          tool.durationMs = event.durationMs;
        }
        this.emit({
          type: "tool_end",
          callId: event.toolCallId,
          view,
          isError: event.isError,
          durationMs: event.durationMs,
          ...linked,
          ...(bashJob === undefined ? {} : { bashJob }),
        });
        if (Tools.effectOf(event.toolName)?.kind !== "readOnly") {
          this.invalidatePickers("files");
          // Worktree writes don't touch `.git`, so the watch won't see them.
          void this.git.refresh(this.host.cwd);
        }
        return;
      }
      case "entry_appended":
        void this.flushDurable();
        return;
      case "queue_update":
        this.emit(this.sessionState());
        return;
      // Don't await: pi appends the entry only after this listener returns.
      case "message_end": {
        if (event.message.role === "assistant") {
          const open = this.liveTurn.at(-1);
          if (open) {
            open.ended = true;
          }
        }
        void this.flushDurable();
        return;
      }
      case "turn_end": {
        const usage =
          event.message.role === "assistant" ? event.message.usage : undefined;
        this.emit({
          type: "turn_end",
          stats: {
            inputTokens: usage?.input ?? 0,
            outputTokens: usage?.output ?? 0,
            costUsd: usage?.cost.total ?? 0,
            durationMs: Date.now() - this.turnStartedAt,
          },
        });
        return;
      }
      case "agent_settled":
        this.interrupted = event.aborted;
        void this.flushDurable().then(() => {
          // Clear only after the superseding durable events are sent.
          this.liveTurn = [];
          this.emit(this.sessionState());
        });
        return;
      default:
        return;
    }
  }

  private currentMessage(): LiveMessage {
    return this.liveTurn.at(-1) ?? this.startMessage();
  }

  private startMessage(): LiveMessage {
    this.liveMessageId += 1;
    const message: LiveMessage = {
      messageId: `${this.sessionId}:live:${this.liveMessageId}`,
      text: "",
      thinking: "",
      ended: false,
      retired: false,
      tools: [],
    };
    this.liveTurn.push(message);
    this.emit({
      type: "message_start",
      role: "assistant",
      messageId: message.messageId,
    });
    return message;
  }

  // Pi re-sends the whole message each update; only an appended suffix becomes a delta.
  private emitDelta(
    message: LiveMessage,
    channel: "text" | "thinking",
    next: string
  ): void {
    const sent = message[channel];
    if (!next.startsWith(sent) || next === sent) {
      return;
    }
    this.emit({
      type: channel === "text" ? "text_delta" : "thinking_delta",
      messageId: message.messageId,
      delta: next.slice(sent.length),
    });
    message[channel] = next;
  }

  private locate(
    callId: string
  ): { readonly message: LiveMessage; readonly at: number } | undefined {
    for (const message of this.liveTurn) {
      const at = message.tools.findIndex((tool) => tool.callId === callId);
      if (at !== -1) {
        return { message, at };
      }
    }
    return undefined;
  }

  /** Shows a call as soon as the model starts writing it, rather than once it runs. */
  private streamCall(
    message: LiveMessage,
    call: StreamedCall,
    complete: boolean
  ): void {
    // Some providers learn the id or name only after the first chunk.
    if (call.id === "" || call.name === "") {
      return;
    }
    const now = Date.now();
    const tool = this.findTool(call.id);
    if (
      tool !== undefined &&
      (tool.started || (!complete && now - tool.viewedAt < STREAM_VIEW_MS))
    ) {
      return;
    }
    const view = Tools.viewOf({
      name: call.name,
      args: call.arguments,
      isPartial: true,
      cwd: this.host.cwd,
    });
    const linked = this.linkOf(
      { toolName: call.name, toolCallId: call.id },
      call.arguments,
      undefined,
      false
    );
    if (tool !== undefined) {
      tool.args = call.arguments;
      tool.viewedAt = now;
      // Most views show only a path or a command, which stops changing early.
      if (
        JSON.stringify([view, linked]) ===
        JSON.stringify([tool.view, tool.linked])
      ) {
        return;
      }
      tool.view = view;
      tool.linked = linked;
      this.emit({ type: "tool_update", callId: call.id, view, ...linked });
      return;
    }
    this.addTool(message, {
      callId: call.id,
      name: call.name,
      args: call.arguments,
      view,
      linked,
      started: false,
    });
  }

  private addTool(
    message: LiveMessage,
    tool: Pick<
      LiveTool,
      "callId" | "name" | "args" | "view" | "linked" | "started"
    >
  ): void {
    message.tools.push({
      ...tool,
      isError: false,
      done: false,
      durationMs: undefined,
      viewedAt: Date.now(),
    });
    this.emit({
      type: "tool_call",
      callId: tool.callId,
      name: tool.name,
      messageId: message.messageId,
      view: tool.view,
      ...tool.linked,
    });
  }

  private linkOf(
    event: { readonly toolName: string; readonly toolCallId: string },
    args: unknown,
    details: unknown,
    running: boolean
  ): LiveTool["linked"] {
    return SubagentChild.of({
      name: event.toolName,
      callId: event.toolCallId,
      args,
      details,
      running,
      sessionId: this.sessionId,
    });
  }

  private findTool(callId: string): LiveTool | undefined {
    const found = this.locate(callId);
    return found === undefined ? undefined : found.message.tools[found.at];
  }

  /** Serialized: concurrent reads would race on `sentSeq` and duplicate or reorder lines. */
  private flushDurable(): Promise<void> {
    const done = this.draining.then(() => this.drainDurable());
    this.draining = done.catch(() => {});
    return done;
  }

  // Coalesces a burst of file changes into one drain queued behind the current one.
  private scheduleDrain(): void {
    if (this.drainQueued) {
      return;
    }
    this.drainQueued = true;
    void this.draining
      .then(() => {
        this.drainQueued = false;
        return this.flushDurable();
      })
      .catch(() => {});
  }

  // Put each retire immediately after its replacement so they stay in the same chunk.
  private async drainDurable(): Promise<void> {
    await this.projection.drain();
    const fresh = this.projection.since(this.sentSeq);
    this.sentSeq = this.projection.head;
    const batch: StreamEvent[] = [];
    for (const event of fresh) {
      batch.push(event);
      if (event.type === "message" && event.role === "assistant") {
        const retired = this.retireLive(event.messageId);
        if (retired) {
          batch.push(retired);
        }
      }
      if (event.type === "tool_result") {
        this.settleLive(event.callId);
      }
    }
    if (batch.length > 0) {
      this.emit({ type: "replay", events: batch });
    }
  }

  // The oldest *ended* message; a retired one with tools stays until they settle.
  private retireLive(replacedBy: string): EphemeralEvent | undefined {
    const retired = this.liveTurn.find(
      (message) => message.ended && !message.retired
    );
    if (!retired) {
      return undefined;
    }
    retired.text = "";
    retired.thinking = "";
    retired.retired = true;
    if (retired.tools.length === 0) {
      this.liveTurn = this.liveTurn.filter((message) => message !== retired);
    }
    return {
      type: "message_retire",
      messageId: retired.messageId,
      replacedBy,
    };
  }

  private settleLive(callId: string): void {
    const found = this.locate(callId);
    if (found === undefined) {
      return;
    }
    const { message } = found;
    message.tools.splice(found.at, 1);
    if (message.retired && message.tools.length === 0) {
      this.liveTurn = this.liveTurn.filter((held) => held !== message);
    }
  }

  private emit(event: ServerEvent): void {
    // Observers first, so their broadcasts precede this event on every socket.
    for (const observer of this.observers) {
      observer(event);
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
