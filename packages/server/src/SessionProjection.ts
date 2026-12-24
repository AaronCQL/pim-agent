import type {
  AgentMessage,
  AgentToolResult,
} from "@earendil-works/pi-agent-core";
import type {
  CustomMessageEntry,
  FileEntry,
} from "@earendil-works/pi-coding-agent";

import { BashJob, type BashJobLogs } from "#core/extensions/bash/BashJob";
import { bashNoticeView, bashResultView } from "#core/extensions/bash/render";
import {
  subagentNoticeView,
  subagentResultView,
} from "#core/extensions/subagent/render";
import { SubagentNotice } from "#core/extensions/subagent/SubagentNotice";
import { SubagentResult } from "#core/extensions/subagent/SubagentResult";
import { EventLog, type LoggedEntry } from "#core/session/EventLog";
import { MessageText } from "#core/session/MessageText";
import { UserPrompt } from "#core/session/UserPrompt";
import { Json } from "#core/shared/Json";
import { Tools } from "#core/shared/Tools";
import type { DurableEvent, ToolCallView } from "#protocol/ServerEvent";
import { attachmentView } from "./AttachmentEndpoint";
import { SubagentChild } from "./SubagentChild";

/** Target page size; whole turns and MAX_PAGE_EVENTS take precedence. */
export const PAGE_EVENTS = 50;
/** A page exceeds this only for one assistant message's tool calls and their results; a call is never split from its results. */
export const MAX_PAGE_EVENTS = 2 * PAGE_EVENTS;

export type TranscriptPage = {
  readonly events: readonly DurableEvent[];
  readonly start: number;
};

/** Projects pi's session file into durable events: at most one per line, tagged with the line ordinal. */
export class SessionProjection {
  private readonly log: EventLog;
  private readonly cwd: () => string;
  private readonly sessionId: string | undefined;
  private readonly events: DurableEvent[] = [];
  /** Tool call args by call id. */
  private readonly callArgs = new Map<string, unknown>();
  private readonly bashLogs = new Map<string, BashJobLogs>();
  private draining: Promise<void> = Promise.resolve();
  private highest = 0;

  /** `sessionId` is the session the log belongs to; its synchronous subagent runs open their logs. */
  public constructor(path: string, cwd: () => string, sessionId?: string) {
    this.log = new EventLog(path);
    this.cwd = cwd;
    this.sessionId = sessionId;
  }

  /** Highest line ordinal projected, whether or not it emitted. */
  public get head(): number {
    return this.highest;
  }

  public since(fromSeq: number): readonly DurableEvent[] {
    return this.events.slice(this.firstAfter(fromSeq));
  }

  /** Exclusive start of the page ending at or before `through`. */
  public cutBefore(through: number): number {
    const first = pageStart(this.events, this.firstAfter(through));
    return this.events[first - 1]?.seq ?? 0;
  }

  public page(through: number): TranscriptPage {
    const start = this.cutBefore(through);
    return {
      events: this.events.slice(
        this.firstAfter(start),
        this.firstAfter(through)
      ),
      start,
    };
  }

  private firstAfter(seq: number): number {
    let low = 0;
    let high = this.events.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.events[mid]!.seq > seq) {
        high = mid;
      } else {
        low = mid + 1;
      }
    }
    return low;
  }

  /** A detached bash call's logs, by its job id; only what the session itself recorded. */
  public bashJobLogs(jobId: string): BashJobLogs | undefined {
    return this.bashLogs.get(jobId);
  }

  /** Reads what pi appended since the last drain. Serialized: overlapping reads would double-project lines. */
  public async drain(): Promise<readonly DurableEvent[]> {
    const before = this.events.length;
    const done = this.draining.then(async () => {
      for (const logged of await this.log.read(this.highest)) {
        this.highest = logged.seq;
        const event = this.project(logged);
        if (event) {
          this.events.push(event);
        }
      }
    });
    this.draining = done.catch(() => {});
    await done;
    return this.events.slice(before);
  }

  private project(logged: LoggedEntry): DurableEvent | undefined {
    const { seq, entry } = logged;
    if (entry.type === "compaction") {
      return {
        seq,
        type: "notice",
        severity: "info",
        text:
          Json.asRecord(entry.details)?.["type"] === "handoff"
            ? `Context handed off (${entry.tokensBefore} tokens before).`
            : `Context compacted (${entry.tokensBefore} tokens before).`,
      };
    }
    if (entry.type === "custom_message") {
      return (
        bashResult(seq, entry) ??
        bashNotice(seq, entry) ??
        subagentResult(seq, entry) ??
        subagentNotice(seq, entry)
      );
    }
    if (!isMessageEntry(entry)) {
      return undefined;
    }
    const message = entry.message;
    const timestamp = Date.parse(entry.timestamp);
    switch (message.role) {
      case "user": {
        const said = UserPrompt.of(message.content);
        const attachments = said.files.map(attachmentView);
        return {
          seq,
          type: "message",
          messageId: entry.id,
          role: "user",
          text: said.text,
          timestamp,
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(said.skill === undefined ? {} : { skill: said.skill }),
        };
      }
      case "assistant": {
        const toolCalls: ToolCallView[] = [];
        for (const part of message.content) {
          if (part.type !== "toolCall") {
            continue;
          }
          this.callArgs.set(part.id, part.arguments);
          toolCalls.push({
            callId: part.id,
            name: part.name,
            view: Tools.viewOf({
              name: part.name,
              args: part.arguments,
              isPartial: true,
              cwd: this.cwd(),
            }),
            ...SubagentChild.of({
              name: part.name,
              callId: part.id,
              args: part.arguments,
              details: undefined,
              running: false,
              sessionId: this.sessionId,
            }),
          });
        }
        const thinking = MessageText.textOf(message.content, "thinking");
        const error =
          message.stopReason === "error"
            ? (message.errorMessage ?? "The model call failed.")
            : undefined;
        return {
          seq,
          type: "message",
          messageId: entry.id,
          role: "assistant",
          text: MessageText.textOf(message.content),
          timestamp,
          ...(thinking ? { thinking } : {}),
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(error === undefined ? {} : { error }),
        };
      }
      case "toolResult": {
        const args = this.callArgs.get(message.toolCallId) ?? {};
        const spawn =
          message.toolName === "bash"
            ? BashJob.fromSpawn(message.details)
            : undefined;
        if (spawn !== undefined) {
          this.bashLogs.set(spawn.jobId, spawn);
        }
        const result = {
          content: withoutImages(message.content),
          details: message.details,
        } as AgentToolResult<unknown>;
        return {
          seq,
          type: "tool_result",
          callId: message.toolCallId,
          name: message.toolName,
          isError: message.isError,
          durationMs: message.durationMs,
          view: Tools.viewOf({
            name: message.toolName,
            args,
            isError: message.isError,
            result,
            isPartial: false,
            cwd: this.cwd(),
          }),
          ...SubagentChild.of({
            name: message.toolName,
            callId: message.toolCallId,
            args,
            details: message.details,
            running: false,
            sessionId: this.sessionId,
          }),
          ...(spawn === undefined ? {} : { bashJob: spawn.jobId }),
        };
      }
      default:
        return undefined;
    }
  }
}

/** Aim for PAGE_EVENTS; keep turns whole within MAX_PAGE_EVENTS when possible. */
function pageStart(events: readonly DurableEvent[], end: number): number {
  if (end <= PAGE_EVENTS) {
    return 0;
  }
  const budget = Math.max(0, end - MAX_PAGE_EVENTS);
  let firstTurn = end;
  for (let index = end - 1; index >= budget; index -= 1) {
    const event = events[index]!;
    if (event.type === "message" && event.role === "user") {
      firstTurn = index;
      if (end - firstTurn >= PAGE_EVENTS) {
        return firstTurn;
      }
    }
  }
  if (budget === 0) {
    return 0;
  }
  return firstTurn < end ? firstTurn : splitTurn(events, budget, end);
}

function splitTurn(
  events: readonly DurableEvent[],
  budget: number,
  end: number
): number {
  let assistant: number | undefined;
  for (let index = budget; index < end; index += 1) {
    const event = events[index]!;
    if (event.type === "message" && event.role === "assistant") {
      if (event.text !== "") {
        return index;
      }
      assistant ??= index;
    }
  }
  if (assistant !== undefined) {
    return assistant;
  }
  let first = budget;
  while (first > 0 && events[first]?.type === "tool_result") {
    first -= 1;
  }
  return first;
}

function bashResult(
  seq: number,
  entry: CustomMessageEntry
): DurableEvent | undefined {
  const details = BashJob.resultDetails(entry);
  return (
    details && {
      seq,
      type: "bash_result",
      messageId: entry.id,
      jobId: details.jobId,
      handle: details.handle,
      state: details.state,
      view: bashResultView(details, MessageText.textOf(entry.content)),
      timestamp: Date.parse(entry.timestamp),
    }
  );
}

function bashNotice(
  seq: number,
  entry: CustomMessageEntry
): DurableEvent | undefined {
  const details = BashJob.noticeDetails(entry);
  return (
    details && {
      seq,
      type: "bash_notice",
      messageId: entry.id,
      jobId: details.jobId,
      handle: details.handle,
      view: bashNoticeView(details),
    }
  );
}

function subagentResult(
  seq: number,
  entry: CustomMessageEntry
): DurableEvent | undefined {
  const details = SubagentResult.detailsOf(entry);
  if (details === undefined) {
    return undefined;
  }
  return {
    seq,
    type: "subagent_result",
    messageId: entry.id,
    jobId: details.jobId,
    ...(typeof details.handle === "string" ? { handle: details.handle } : {}),
    state: details.state,
    view: subagentResultView({
      content: MessageText.textOf(entry.content),
      details,
    }),
    timestamp: Date.parse(entry.timestamp),
  };
}

function subagentNotice(
  seq: number,
  entry: CustomMessageEntry
): DurableEvent | undefined {
  const details = SubagentNotice.detailsOf(entry);
  if (details === undefined) {
    return undefined;
  }
  return {
    seq,
    type: "subagent_notice",
    messageId: entry.id,
    jobId: details.jobId,
    handle: details.handle,
    view: subagentNoticeView(details),
  };
}

type MessageEntry = {
  readonly id: string;
  readonly timestamp: string;
  readonly message: AgentMessage;
};

type ToolResultContent = Extract<
  AgentMessage,
  { role: "toolResult" }
>["content"];

/** Keeps base64 off the websocket; views load images via `details.sha256`. */
function withoutImages(content: ToolResultContent): ToolResultContent {
  return content.some((part) => part.type === "image")
    ? content.map((part) =>
        part.type === "image"
          ? { type: "text" as const, text: "[image]" }
          : part
      )
    : content;
}

function isMessageEntry(entry: FileEntry): entry is FileEntry & MessageEntry {
  return entry.type === "message";
}
