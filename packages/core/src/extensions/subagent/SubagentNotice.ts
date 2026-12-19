import { JobLine } from "../../jobs/JobLine";
import type { CustomMessageLike } from "../../jobs/JobMessage";
import { JobMessageKinds } from "../../jobs/JobMessageKinds";
import type { JobIdentity } from "../../jobs/JobWorker";
import { Json } from "../../shared/Json";

const CUSTOM_TYPE = JobMessageKinds.SUBAGENT_NOTICE;

type ContextNotice = JobIdentity & {
  readonly contextTokens: number;
  readonly contextWindow: number;
};

type Message = JobIdentity & {
  readonly messageId: string;
  readonly message: string;
  readonly waitForReply: boolean;
};

export type SubagentNoticeDetails = Message | ContextNotice;

export type SubagentNoticeMessage = {
  readonly customType: typeof CUSTOM_TYPE;
  readonly content: string;
  readonly display: true;
  readonly details: Message;
};

function of(
  job: JobIdentity,
  message: string,
  waitForReply: boolean
): SubagentNoticeMessage {
  const instruction = waitForReply
    ? ` is waiting for your reply via subagent(action="steer", id="${job.handle}", message="...")`
    : "";
  return {
    customType: CUSTOM_TYPE,
    content: `[subagent job ${job.handle}${instruction}]\n${message}`,
    display: true,
    details: { ...job, messageId: crypto.randomUUID(), message, waitForReply },
  };
}

function line(details: SubagentNoticeDetails): string {
  if ("message" in details) {
    return `${details.waitForReply ? "Question" : "Update"}: ${JobLine.oneLine(details.message)}`;
  }
  return `context at ${Math.floor(JobLine.share(details)! * 100)}%`;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Old logs also use subagent_notice for automatic context updates. */
function detailsOf(
  message: CustomMessageLike
): SubagentNoticeDetails | undefined {
  const record = Json.asRecord(message.details);
  if (
    message.customType !== CUSTOM_TYPE ||
    typeof record?.["jobId"] !== "string" ||
    typeof record["handle"] !== "string"
  ) {
    return undefined;
  }
  if ("message" in record) {
    return typeof record["messageId"] === "string" &&
      typeof record["message"] === "string" &&
      typeof record["waitForReply"] === "boolean"
      ? (record as Message)
      : undefined;
  }
  return isCount(record["contextTokens"]) &&
    isCount(record["contextWindow"]) &&
    record["contextWindow"] > 0
    ? (record as ContextNotice)
    : undefined;
}

export const SubagentNotice = { CUSTOM_TYPE, of, line, detailsOf };
