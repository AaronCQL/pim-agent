import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  estimateTokens,
  type CompactionEntryDraft,
  type ContextWithSystemEvent,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";

import { AutoHandoff } from "../../shared/AutoHandoff";
import { Handoff } from "./Handoff";

type Messages = ContextWithSystemEvent["messages"];

type Preview = {
  readonly draft: CompactionEntryDraft;
  readonly messages: Messages;
};

async function due(
  ctx: ExtensionContext,
  preview?: Messages
): Promise<boolean> {
  const threshold = await AutoHandoff.percent(ctx.model);
  if (threshold === false) {
    return false;
  }
  const usage = ctx.getContextUsage();
  if (!usage) {
    return false;
  }
  if (!preview && usage.percent !== null) {
    return usage.percent >= threshold;
  }
  // Pi reports unknown usage after compaction until a provider sends token counts.
  const messages =
    preview ?? ctx.sessionManager.buildSessionProjection().messages;
  const tokens = messages.reduce((sum, m) => sum + estimateTokens(m), 0);
  return tokens >= (usage.contextWindow * threshold) / 100;
}

function answeredPrompt(message: Messages[number]): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason === "stop" &&
    !message.content.some((part) => part.type === "toolCall")
  );
}

async function summarize(
  ctx: ExtensionContext,
  history: Messages,
  firstKeptEntryId: string | null
): Promise<CompactionEntryDraft | undefined> {
  const { model, signal } = ctx;
  if (!model || signal?.aborted) {
    return undefined;
  }
  // The isolated request doesn't pass through Pi's image-blocking filter.
  const messages = convertToLlm(history)
    .filter((m) => m.role !== "system")
    .map((m) => {
      if (m.role === "assistant" || typeof m.content === "string") {
        return m;
      }
      return {
        ...m,
        content: m.content.map((part) =>
          part.type === "image"
            ? { type: "text" as const, text: "[image omitted from handoff]" }
            : part
        ),
      };
    });
  messages.push({
    role: "user",
    content: Handoff.request("").content,
    timestamp: Date.now(),
  });
  const deadline = AbortSignal.timeout(5 * 60_000);
  const request = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const result = ctx.modelRegistry
    .streamSimple(
      model,
      {
        systemPrompt: ctx.getSystemPrompt(),
        messages,
        tools: [
          {
            name: Handoff.TOOL,
            description: Handoff.description,
            parameters: Handoff.schema,
          },
        ],
      },
      { signal: request }
    )
    .result();
  // A provider may ignore cancellation and never settle its result.
  const cancelled = Promise.withResolvers<void>();
  const cancel = () => cancelled.resolve();
  request.addEventListener("abort", cancel);
  if (request.aborted) {
    cancel();
  }
  const response = await Promise.race([result, cancelled.promise]).finally(() =>
    request.removeEventListener("abort", cancel)
  );
  if (!response || request.aborted) {
    return undefined;
  }
  const calls = response.content.filter((part) => part.type === "toolCall");
  const call = calls[0];
  const note = call?.arguments["note"];
  if (
    (response.stopReason !== "toolUse" && response.stopReason !== "stop") ||
    calls.length !== 1 ||
    call?.name !== Handoff.TOOL ||
    typeof note !== "string" ||
    !note.trim()
  ) {
    return undefined;
  }
  return Handoff.compaction(note, firstKeptEntryId, response.usage);
}

/** The new prompt and any idle job deliveries are already appended at request time. */
async function beforePrompt(
  ctx: ExtensionContext,
  messages: Messages
): Promise<Preview | undefined> {
  const { entries } = ctx.sessionManager.buildSessionProjection();
  const last = entries.findLastIndex(({ messages }) =>
    messages.some(answeredPrompt)
  );
  const answered = entries[last];
  if (!answered) {
    return undefined;
  }
  const branch = ctx.sessionManager.getBranch();
  const cut = branch.findIndex((e) => e.id === answered.sourceEntry.id);
  const keep = branch[cut + 1];
  if (cut < 0 || !keep) {
    return undefined;
  }
  const history = entries
    .slice(0, last + 1)
    .flatMap((e) => e.messages)
    .filter((m) => m.role !== "system");
  const visible = messages.filter((m) => m.role !== "system");
  if (!isDeepStrictEqual(history, visible.slice(0, history.length))) {
    return undefined;
  }
  const draft = await summarize(ctx, history, keep.id);
  if (!draft) {
    return undefined;
  }
  const system = getCurrentSystemMessage(messages);
  return {
    draft,
    messages: [
      ...(system ? [system] : []),
      {
        role: "compactionSummary",
        summary: draft.summary,
        timestamp: Date.now(),
        tokensBefore: ctx.getContextUsage()?.tokens ?? 0,
      },
      ...visible.slice(history.length),
    ],
  };
}

function register(pi: ExtensionAPI, manual: () => boolean): void {
  let checkPrompt = false;
  let pending: Preview | undefined;
  let armed = true;

  pi.on("before_agent_start", () => {
    armed = true;
    pending = undefined;
    checkPrompt = !manual();
  });

  // Pi accepts drafts only at boundaries. Preview the compaction on the first
  // request, committing it only if that request succeeds.
  pi.on("context_with_system", async (event, ctx) => {
    if (!checkPrompt) {
      if (!armed) {
        armed = !(await due(ctx));
      }
      return undefined;
    }
    checkPrompt = false;
    if (!event.messages.some(answeredPrompt) || !(await due(ctx))) {
      return undefined;
    }
    pending = await beforePrompt(ctx, event.messages).catch(() => undefined);
    if (!pending) {
      return undefined;
    }
    armed = !(await due(ctx, pending.messages));
    return { messages: pending.messages };
  });

  pi.on("turn_end", async (event, ctx) => {
    const preview = pending;
    pending = undefined;
    if (
      manual() ||
      event.outcome !== "completed" ||
      ctx.signal?.aborted ||
      (event.message.role === "assistant" &&
        event.message.stopReason === "length")
    ) {
      return undefined;
    }
    // Queued follow-ups start another request without before_agent_start.
    checkPrompt = event.toolResults.length === 0 && armed;
    const drafts = preview ? [preview.draft] : [];
    if (event.toolResults.length && armed) {
      const messages = preview
        ? [...preview.messages, event.message, ...event.toolResults]
        : undefined;
      if (await due(ctx, messages)) {
        armed = false;
        const history =
          messages ?? ctx.sessionManager.buildSessionProjection().messages;
        const draft = await summarize(ctx, history, null).catch(
          () => undefined
        );
        if (draft) {
          drafts.push(draft);
        }
      }
    }
    // Leave other extensions' drafts after the cut. Pi drains its queues and
    // continues the tool loop itself; the note request never runs any tools.
    return drafts.length && !ctx.signal?.aborted
      ? { entries: [...drafts, ...event.entries] }
      : undefined;
  });
}

export const Automatic = { register };
