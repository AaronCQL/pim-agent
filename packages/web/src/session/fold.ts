import type { ToolView, ViewBlock } from "#core/view/ViewBlock";
import type {
  AttachmentView,
  DurableEvent,
  EphemeralEvent,
  QueuedView,
  ServerEvent,
  SubagentChildView,
} from "#protocol/ServerEvent";

export type LiveTool = {
  readonly callId: string;
  readonly name: string;
  readonly view: ToolView;
  readonly isError: boolean;
  readonly isPartial: boolean;
  readonly child: SubagentChildView | undefined;
  readonly bashJob?: string | undefined;
};

/** One assistant message of the in-flight turn. */
export type LiveMessage = {
  readonly messageId: string;
  text: string;
  thinking: string;
  tools: LiveTool[];
  /** The durable copy landed; kept only while its tool calls lack results. */
  retired: boolean;
};

export type SubagentTranscript = {
  readonly callId: string;
  watchId: string;
  historyAttachment: symbol;
  /** Unknown until a cut frame arrives. */
  start: number | undefined;
  durable: DurableEvent[];
};

/** The bash job whose output the modal shows. */
export type BashOutputView = {
  readonly jobId: string;
  watchId: string;
  stdout: string;
  stderr: string;
  /** Earlier output is only in the log. */
  trimmed: boolean;
  /** The logs could not be read: swept, or never recorded. */
  gone: boolean;
};

/** Characters held per stream; older output is dropped. */
const HELD_CHARS = 1 << 20;

/** Applies one `bash_output` frame: a restart replaces the stream, else it appends. */
export function applyBashOutput(
  watched: BashOutputView,
  output: {
    readonly stream: "stdout" | "stderr";
    readonly text: string;
    readonly from?: number;
  }
): void {
  const held =
    output.from === undefined
      ? watched[output.stream] + output.text
      : output.text;
  if ((output.from ?? 0) > 0 || held.length > HELD_CHARS) {
    watched.trimmed = true;
  }
  watched[output.stream] =
    held.length > HELD_CHARS ? held.slice(-HELD_CHARS) : held;
}

/** A sent message not yet echoed back by the server. */
export type PendingMessage = {
  readonly id: string;
  readonly text: string;
  readonly attachments?: readonly AttachmentView[];
  readonly timestamp: number;
  readonly queued?: boolean;
  /** Copied from the server's queue rather than sent from here. */
  readonly mirrored?: boolean;
};

export type OptimisticMessage = {
  -readonly [K in keyof PendingMessage]: PendingMessage[K];
};

function liveMessage(live: LiveMessage[], messageId: string): LiveMessage {
  const existing = live.find((message) => message.messageId === messageId);
  if (existing) {
    return existing;
  }
  const message: LiveMessage = {
    messageId,
    text: "",
    thinking: "",
    tools: [],
    retired: false,
  };
  live.push(message);
  return message;
}

type LiveHolder = { live: LiveMessage[] };

type SessionHolder = LiveHolder & {
  durable: DurableEvent[];
  optimistic: OptimisticMessage[];
};

export function applyLive(target: LiveHolder, event: EphemeralEvent): void {
  switch (event.type) {
    case "message_start":
      liveMessage(target.live, event.messageId);
      return;
    case "text_delta":
      liveMessage(target.live, event.messageId).text += event.delta;
      return;
    case "thinking_delta":
      liveMessage(target.live, event.messageId).thinking += event.delta;
      return;
    case "tool_call": {
      const message = liveMessage(target.live, event.messageId);
      if (message.tools.every((tool) => tool.callId !== event.callId)) {
        message.tools.push({
          callId: event.callId,
          name: event.name,
          view: event.view,
          isError: false,
          isPartial: true,
          child: event.child,
        });
      }
      return;
    }
    case "tool_update":
      patchLiveTool(target.live, event.callId, {
        view: event.view,
        child: event.child,
      });
      return;
    case "tool_end":
      patchLiveTool(target.live, event.callId, {
        view: event.view,
        isError: event.isError,
        isPartial: false,
        child: event.child,
        bashJob: event.bashJob,
      });
      return;
    case "message_retire":
      // Keep messages with tools until their results arrive.
      target.live = target.live.flatMap((message) => {
        if (message.messageId !== event.messageId) {
          return [message];
        }
        return message.tools.length === 0
          ? []
          : [{ ...message, text: "", thinking: "", retired: true }];
      });
      return;
    default:
      return;
  }
}

function patchLiveTool(
  live: LiveMessage[],
  callId: string,
  patch: Partial<Omit<LiveTool, "callId" | "name">>
): void {
  for (const message of live) {
    const at = message.tools.findIndex((tool) => tool.callId === callId);
    const existing = message.tools[at];
    if (existing) {
      message.tools[at] = { ...existing, ...patch };
      return;
    }
  }
}

// Rebuilt rather than edited in place: an earlier event in the batch may have replaced the message.
function settleLiveTool(target: LiveHolder, callId: string): void {
  target.live = target.live
    .map((message) => ({
      ...message,
      tools: message.tools.filter((tool) => tool.callId !== callId),
    }))
    .filter((message) => !message.retired || message.tools.length > 0);
}

export function applyChild(
  target: SubagentTranscript,
  event: DurableEvent
): void {
  if (event.seq > (target.durable.at(-1)?.seq ?? 0)) {
    target.durable.push(event);
  }
}

/** Also drops the optimistic row a user message supersedes. */
export function ingestDurable(
  target: SessionHolder,
  event: DurableEvent
): void {
  target.durable.push(event);
  if (event.type === "tool_result") {
    settleLiveTool(target, event.callId);
  } else if (event.type === "message" && event.role === "user") {
    // The server may prepend taken-back queued text. A message matching no row came from another
    // surface, or was expanded from a template; the latter is cleared once the turn goes idle.
    const at = target.optimistic.findIndex(
      (pending) =>
        event.text.startsWith(pending.text) ||
        event.text.includes(`\n\n${pending.text}`)
    );
    if (at !== -1) {
      // Filter, not splice: a store patch may apply to a newer array.
      target.optimistic = target.optimistic.filter((_, index) => index !== at);
    }
  }
}

/** Shows what the server holds queued, unless a send from here already stands for it. */
export function mirrorQueued(
  target: SessionHolder,
  queued: QueuedView | undefined
): void {
  if (
    target.optimistic.some((pending) => pending.queued && !pending.mirrored)
  ) {
    return;
  }
  const mirror = target.optimistic.find((pending) => pending.mirrored);
  if (mirror && queued && sameQueued(mirror, queued)) {
    return;
  }
  if (mirror === undefined && queued === undefined) {
    return;
  }
  const kept = target.optimistic.filter((pending) => !pending.mirrored);
  target.optimistic =
    queued === undefined
      ? kept
      : [
          ...kept,
          {
            id: "mirrored",
            text: queued.text,
            ...(queued.attachments === undefined
              ? {}
              : { attachments: queued.attachments }),
            timestamp: mirror?.timestamp ?? Date.now(),
            queued: true,
            mirrored: true,
          },
        ];
}

function sameQueued(row: OptimisticMessage, queued: QueuedView): boolean {
  const urls = (attachments: readonly AttachmentView[] | undefined) =>
    (attachments ?? []).map((attachment) => attachment.url).join("\n");
  return (
    row.text === queued.text &&
    urls(row.attachments) === urls(queued.attachments)
  );
}

/** The opening text, if the beginning of the transcript is loaded. */
export function openingMessage(target: {
  readonly start: number;
  readonly durable: readonly DurableEvent[];
  readonly optimistic: readonly OptimisticMessage[];
}): string | undefined {
  if (target.start > 0) {
    return undefined;
  }
  for (const event of target.durable) {
    if (event.type === "message" && event.role === "user") {
      return event.text || namesOf(event.attachments);
    }
  }
  const first = target.optimistic[0];
  return first && (first.text || namesOf(first.attachments));
}

function namesOf(attachments: readonly AttachmentView[] | undefined): string {
  return (attachments ?? []).map((file) => file.name).join(", ");
}

export function resolveUrls<TEvent extends ServerEvent>(
  event: TEvent,
  absolute: (url: string) => string
): TEvent {
  switch (event.type) {
    case "message":
      if (event.attachments === undefined && event.toolCalls === undefined) {
        return event;
      }
      return {
        ...event,
        ...(event.attachments === undefined
          ? {}
          : {
              attachments: event.attachments.map((file) => ({
                ...file,
                url: absolute(file.url),
              })),
            }),
        ...(event.toolCalls === undefined
          ? {}
          : {
              toolCalls: event.toolCalls.map((call) => ({
                ...call,
                view: resolveViewUrls(call.view, absolute),
              })),
            }),
      };
    case "tool_call":
    case "tool_update":
    case "tool_end":
    case "tool_result":
    case "bash_result":
    case "subagent_result":
      return { ...event, view: resolveViewUrls(event.view, absolute) };
    default:
      return event;
  }
}

function resolveViewUrls(
  view: ToolView,
  absolute: (url: string) => string
): ToolView {
  const walk = (blocks: readonly ViewBlock[]): readonly ViewBlock[] =>
    blocks.map((block) => {
      switch (block.kind) {
        case "attachment":
          return { ...block, url: absolute(block.url) };
        case "section":
          return { ...block, content: walk(block.content) };
        case "list":
          return { ...block, items: walk(block.items) };
        default:
          return block;
      }
    });

  return {
    ...view,
    title: walk(view.title),
    ...(view.summary === undefined ? {} : { summary: walk(view.summary) }),
    ...(view.body === undefined ? {} : { body: walk(view.body) }),
  };
}
