import { Json } from "../shared/Json";
import { JobLine, type ContextUsage } from "./JobLine";
import type { JobIdentity, JobUsage } from "./JobWorker";

const SUBAGENT_RESULT = "subagent_result";
const BASH_RESULT = "bash_result";
const SUBAGENT_NOTICE = "subagent_notice";

export type NoticeLevel = Exclude<
  ReturnType<typeof JobLine.fill>,
  "ok" | undefined
>;
type Notice = JobIdentity &
  JobUsage & {
    readonly contextTokens: number;
    readonly contextWindow: number;
    readonly elapsedMs: number;
  };

type Kind = { readonly customType: string; readonly kind: string } & (
  | {
      readonly role: "result";
      readonly spawnTool: string;
      readonly stopTool?: string;
    }
  | {
      readonly role: "notice";
      readonly read: (details: unknown) =>
        | {
            readonly jobId: string;
            readonly level: string | undefined;
            readonly rank: number;
          }
        | undefined;
    }
);

function noticeLevel(usage: ContextUsage): NoticeLevel | undefined {
  const fill = JobLine.fill(usage);
  return fill === "ok" ? undefined : fill;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function subagentNotice(details: unknown): Notice | undefined {
  const record = Json.asRecord(details);
  return typeof record?.["jobId"] === "string" &&
    typeof record["handle"] === "string" &&
    isCount(record["contextTokens"]) &&
    isCount(record["contextWindow"]) &&
    record["contextWindow"] > 0 &&
    isCount(record["turns"]) &&
    isCount(record["cost"]) &&
    isCount(record["elapsedMs"])
    ? (record as Notice)
    : undefined;
}

const kinds = [
  {
    customType: SUBAGENT_RESULT,
    kind: "subagent",
    role: "result",
    spawnTool: "subagent",
    stopTool: "subagent",
  },
  {
    customType: BASH_RESULT,
    kind: "bash",
    role: "result",
    spawnTool: "bash",
  },
  {
    customType: SUBAGENT_NOTICE,
    kind: "subagent",
    role: "notice",
    read: (details) => {
      const notice = subagentNotice(details);
      if (notice === undefined) {
        return undefined;
      }
      const level = noticeLevel(notice);
      return { jobId: notice.jobId, level, rank: level === "full" ? 1 : 0 };
    },
  },
] as const satisfies readonly Kind[];

export type JobKind = (typeof kinds)[number]["kind"];
type DescribedKind = (typeof kinds)[number];
export type JobMessageType = DescribedKind["customType"];
export type JobResultType = Extract<
  DescribedKind,
  { role: "result" }
>["customType"];
export type JobNoticeType = Extract<
  DescribedKind,
  { role: "notice" }
>["customType"];

export const JobMessageKinds = {
  kinds: kinds as readonly Kind[],
  SUBAGENT_RESULT,
  BASH_RESULT,
  SUBAGENT_NOTICE,
  subagentNotice,
  noticeLevel,
} as const;
