import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

import { JobLine } from "../../jobs/JobLine";
import { Json } from "../../shared/Json";
import { Renderer } from "../../shared/Renderer";
import type { ToolViewInput } from "../../shared/Tools";
import type { Span, Tone, ToolView, ViewBlock } from "../../view/ViewBlock";
import type {
  SpawnDetails,
  SubagentAction,
  SubagentArgs,
  subagentSchema,
  SubagentToolDetails,
} from "./schema";
import type { SubagentDetails } from "./subagent";
import type { JobState } from "./JobState";
import { SubagentNotice, type SubagentNoticeDetails } from "./SubagentNotice";
import type { SubagentResultMessage } from "./SubagentResult";

type SubagentViewInput = ToolViewInput<
  typeof subagentSchema,
  SubagentToolDetails
>;

type RunViewInput = {
  readonly prompt: string | undefined;
  readonly result: AgentToolResult<SubagentDetails | undefined> | undefined;
  readonly isPartial: boolean;
};

const STATE_TONES = {
  done: "accent",
  failed: "error",
  stopped: "warning",
  interrupted: "error",
} as const satisfies Record<JobState, Tone>;

export function subagentView({
  args,
  result,
  isPartial,
}: SubagentViewInput): ToolView {
  const call = (args ?? {}) as SubagentArgs;
  const details = result?.details;
  const job =
    details !== undefined && "action" in details ? details : undefined;
  const action = job?.action ?? call.action ?? "spawn";
  if (action !== "spawn") {
    return actionView(action, call, result, isPartial);
  }
  if (job?.action === "spawn") {
    return spawnedView(job);
  }
  return runView({
    prompt: call.prompt,
    result: result as RunViewInput["result"],
    isPartial,
  });
}

/** A `subagent_result` message, laid out as the run it reports. */
export function subagentResultView(
  message: Pick<SubagentResultMessage, "content" | "details">
): ToolView {
  const { details } = message;
  const run = runView({
    prompt: details.prompt,
    result: { content: [{ type: "text", text: message.content }], details },
    isPartial: false,
  });
  const notice = resultNotice(message);
  return {
    ...run,
    labelTone: STATE_TONES[details.state],
    title: JobLine.row([
      { text: details.handle },
      ...(details.state === "done"
        ? []
        : [{ text: stateText(details), tone: STATE_TONES[details.state] }]),
      ...usageSpans(details, false),
    ]),
    body: notice === undefined ? run.body : [notice, ...(run.body ?? [])],
  };
}

/** A child message or legacy context notice, as a subagent row. */
export function subagentNoticeView(details: SubagentNoticeDetails): ToolView {
  return {
    label: "Subagent",
    icon: "robot",
    labelTone: "accent",
    title: JobLine.row([
      { text: details.handle },
      {
        text: SubagentNotice.line(details),
        tone:
          "message" in details
            ? details.waitForReply
              ? "warning"
              : "accent"
            : (JobLine.tone(details) ?? "warning"),
      },
    ]),
  };
}

/** A child's `notify` call, in its own transcript. */
export function notifyView({ args }: { readonly args: unknown }): ToolView {
  const message = Json.asRecord(args)?.["message"];
  return {
    label: "Notify",
    icon: "robot",
    title: JobLine.row([
      {
        text:
          typeof message === "string" ? `"${JobLine.oneLine(message)}"` : "...",
      },
    ]),
  };
}

export function formatCallTitle(prompt: string | undefined): string {
  return (prompt ?? "...").split(/\r?\n/u)[0]?.trim() || "...";
}

/** The usage line as plain text, for streaming updates. */
export function formatTopLine(details: SubagentDetails): string {
  return usageSpans(details, details.stopReason === undefined)
    .map((span) => span.text)
    .join(JobLine.SEPARATOR);
}

function resultNotice({
  content,
  details,
}: Pick<SubagentResultMessage, "content" | "details">): ViewBlock | undefined {
  if (details.state === "stopped") {
    return details.reason === undefined
      ? undefined
      : { kind: "notice", severity: "info", text: details.reason };
  }
  if (details.state === "done") {
    return undefined;
  }
  const line = content.split("\n")[1]?.trim() ?? "";
  return line === ""
    ? undefined
    : { kind: "notice", severity: "error", text: line };
}

function stateText(details: SubagentResultMessage["details"]): string {
  return details.state === "stopped" && details.stoppedBy !== undefined
    ? `stopped by ${details.stoppedBy}`
    : details.state;
}

function runView({ prompt, result, isPartial }: RunViewInput): ToolView {
  return {
    label: "Subagent",
    icon: "robot",
    labelTone: labelTone(result, isPartial),
    title: JobLine.row(
      result?.details === undefined ? [] : usageSpans(result.details, isPartial)
    ),
    body: bodyBlocks(prompt, result),
  };
}

function spawnedView(details: SpawnDetails): ToolView {
  return {
    label: "Subagent",
    icon: "robot",
    labelTone: "accent",
    title: JobLine.row([
      { text: details.handle },
      { text: "started", tone: "muted" },
    ]),
    body: echo(details.prompt),
  };
}

function actionView(
  action: Exclude<SubagentAction, "spawn">,
  call: SubagentArgs,
  result: AgentToolResult<SubagentToolDetails | undefined> | undefined,
  isPartial: boolean
): ToolView {
  const text = actionText(action, result);
  const reason = action === "stop" ? call.reason : undefined;
  return {
    label: "Subagent",
    icon: "robot",
    labelTone: isPartial || result === undefined ? "warning" : "accent",
    title: JobLine.row([
      ...(call.id === undefined ? [] : [{ text: call.id }]),
      { text: action },
    ]),
    body: [
      ...(reason === undefined
        ? []
        : [{ kind: "text" as const, text: `Reason: ${reason}` }]),
      ...(action === "steer" ? echo(call.message) : []),
      ...(text === "" ? [] : [{ kind: "text" as const, text }]),
    ],
  };
}

function actionText(
  action: Exclude<SubagentAction, "spawn">,
  result: AgentToolResult<SubagentToolDetails | undefined> | undefined
): string {
  if (result === undefined || action === "steer") {
    return "";
  }
  const text = Renderer.firstText(result);
  const details = result.details;
  if (
    action === "stop" &&
    details !== undefined &&
    "action" in details &&
    details.action === "stop"
  ) {
    return details.result === undefined
      ? ""
      : text.split("\n").slice(1).join("\n").trim();
  }
  return text;
}

function labelTone(
  result: RunViewInput["result"],
  isPartial: boolean
): ToolView["labelTone"] {
  if (isPartial || result === undefined) {
    return "warning";
  }
  return result.details === undefined ? "error" : "accent";
}

function usageSpans(
  details: SubagentDetails,
  isPartial: boolean
): readonly Span[] {
  // pi empties `details` on failure, and old sessions lack usage.
  if (details.usage === undefined) {
    return [];
  }
  const tone: Tone = isPartial ? "warning" : "muted";
  return JobLine.usage({
    ...details.usage,
    contextWindow: details.contextWindow,
  }).map((span) => ({ tone, ...span }));
}

/** The call's own words, as dimmed markdown. */
function echo(text: string | undefined): readonly ViewBlock[] {
  return text !== undefined && text.trim() !== ""
    ? [{ kind: "markdown", text: text.trim(), echo: true }]
    : [];
}

function bodyBlocks(
  prompt: string | undefined,
  result: RunViewInput["result"]
): readonly ViewBlock[] {
  const blocks: ViewBlock[] = [...echo(prompt)];
  if (result === undefined) {
    return blocks;
  }

  const details = result.details;

  const text = details?.fullOutput ?? Renderer.firstText(result);
  if (text !== "") {
    blocks.push({ kind: "markdown", text });
  }

  const pairs = footPairs(details);
  if (pairs.length > 0) {
    blocks.push({ kind: "kv", pairs });
  }

  return blocks;
}

function footPairs(
  details: SubagentDetails | undefined
): ReadonlyArray<readonly [string, string]> {
  if (details === undefined) {
    return [];
  }
  const { model, failover } = details;
  return [
    ...(model === undefined ? [] : [["model", model] as const]),
    ...(failover === undefined
      ? []
      : [["failed over", `${failover.from}: ${failover.reason}`] as const]),
  ];
}
