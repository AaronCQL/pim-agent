import { JobLine } from "../../jobs/JobLine";
import type { CustomMessageLike } from "../../jobs/JobMessage";
import { JobMessageKinds, type NoticeLevel } from "../../jobs/JobMessageKinds";
import type { JobUsage } from "../../jobs/JobWorker";
import { Format } from "../../shared/Format";
import type { ToolTrace } from "./subagent";
import { SubagentResult } from "./SubagentResult";

const CUSTOM_TYPE = JobMessageKinds.SUBAGENT_NOTICE;
const RECENT_TOOLS = 3;
const HAND_OFF =
  "(tell it to commit work in progress and report what's done, what's left, its decisions and anything failing)";
const ADVICE = {
  warn: `Your call: let it finish, steer it to wrap up, or steer it to hand off ${HAND_OFF}. Doing nothing is fine.`,
  full: `It is running out of room: steer it to hand off now ${HAND_OFF}, unless it is about to finish.`,
} as const satisfies Record<NoticeLevel, string>;

export type SubagentNoticeDetails = {
  readonly jobId: string;
  /** The job's short name in its session, `j3`. */
  readonly handle: string;
  readonly contextTokens: number;
  readonly contextWindow: number;
  readonly turns: number;
  readonly elapsedMs: number;
  readonly cost: number;
  readonly tools: readonly ToolTrace[];
};

export type SubagentNoticeMessage = {
  readonly customType: typeof CUSTOM_TYPE;
  readonly content: string;
  readonly display: true;
  readonly details: SubagentNoticeDetails;
};

export type NoticeStats = Omit<SubagentNoticeDetails, "tools">;

function percent(details: SubagentNoticeDetails): string {
  return `${Math.floor(JobLine.share(details)! * 100)}%`;
}

function stats(usage: JobUsage, elapsedMs: number): readonly string[] {
  return [
    ...JobLine.usage(usage).map((span) => span.text),
    Format.formatElapsed(elapsedMs),
  ];
}

function of(
  job: NoticeStats,
  tools: readonly ToolTrace[]
): SubagentNoticeMessage {
  const details: SubagentNoticeDetails = {
    jobId: job.jobId,
    handle: job.handle,
    contextTokens: job.contextTokens,
    contextWindow: job.contextWindow,
    turns: job.turns,
    elapsedMs: job.elapsedMs,
    cost: job.cost,
    tools: tools.slice(-RECENT_TOOLS),
  };
  return {
    customType: CUSTOM_TYPE,
    content: [
      `[subagent job ${details.handle} at ${percent(details)} context, still running]`,
      stats(details, details.elapsedMs).join(" · "),
      ...SubagentResult.toolLines(details.tools),
      ADVICE[JobMessageKinds.noticeLevel(details) ?? "warn"],
    ].join("\n"),
    display: true,
    details,
  };
}

/** What every surface shows for a notice, after the job's handle. */
function line(details: SubagentNoticeDetails): string {
  return `context at ${percent(details)}`;
}

/** A custom message's details, if it is a `subagent_notice` with every field `line` reads. */
function detailsOf(
  message: CustomMessageLike
): SubagentNoticeDetails | undefined {
  return message.customType === CUSTOM_TYPE
    ? (JobMessageKinds.subagentNotice(message.details) as
        | SubagentNoticeDetails
        | undefined)
    : undefined;
}

export const SubagentNotice = {
  CUSTOM_TYPE,
  level: JobMessageKinds.noticeLevel,
  of,
  line,
  detailsOf,
};
