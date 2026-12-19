import type {
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

import { Json } from "../shared/Json";
import {
  JobMessageKinds,
  type JobMessageType,
  type JobResultType,
} from "./JobMessageKinds";
import type { JobIdentity } from "./JobWorker";

/** What a job sends its parent: messages while it runs, then its result. */
export type JobMessage<Type extends JobMessageType = JobMessageType> = {
  readonly customType: Type;
  readonly content: string;
  readonly display: boolean;
  readonly details: JobIdentity & Readonly<Record<string, unknown>>;
};

export type JobResultMessage = JobMessage<JobResultType>;
export type JobUpdate = JobMessage<typeof JobMessageKinds.SUBAGENT_NOTICE> & {
  readonly details: { readonly messageId: string };
};

export type CustomMessageLike = {
  readonly customType: string;
  readonly details?: unknown;
};

/** `landed`: already on the branch. `due`: append it now. `elsewhere`: its spawn is on another branch, so it waits until that branch is current again. */
export type Placement = "landed" | "due" | "elsewhere";

/** What `JobMessage.placement` reads of a session. */
export type SessionBranches = Pick<
  ExtensionContext["sessionManager"],
  "getBranch" | "getEntries"
>;

function resultDetails(
  message: CustomMessageLike
): (Record<string, unknown> & { readonly jobId: string }) | undefined {
  if (
    !JobMessageKinds.results.some(
      (kind) => kind.customType === message.customType
    )
  ) {
    return undefined;
  }
  const details = Json.asRecord(message.details);
  return typeof details?.["jobId"] === "string"
    ? (details as Record<string, unknown> & { readonly jobId: string })
    : undefined;
}

/** The job a result entry reports, whether delivered separately or by stop. */
function resultJobIdOf(entry: SessionEntry): string | undefined {
  if (entry.type === "custom_message") {
    return resultDetails(entry)?.jobId;
  }
  if (
    entry.type !== "message" ||
    entry.message.role !== "toolResult" ||
    entry.message.isError
  ) {
    return undefined;
  }
  const { toolName, details } = entry.message;
  if (!JobMessageKinds.results.some((kind) => kind.stopTool === toolName)) {
    return undefined;
  }
  const stop = Json.asRecord(details);
  const result =
    stop?.["action"] === "stop" ? Json.asRecord(stop["result"]) : undefined;
  return typeof result?.["jobId"] === "string" ? result["jobId"] : undefined;
}

/** Tells a job's messages apart from each other and from its result. */
function keyOf(message: CustomMessageLike): string | undefined {
  const result = resultDetails(message);
  if (result !== undefined) {
    return `${message.customType}:${result.jobId}`;
  }
  const details = Json.asRecord(message.details);
  return message.customType === JobMessageKinds.SUBAGENT_NOTICE &&
    typeof details?.["jobId"] === "string" &&
    typeof details["messageId"] === "string"
    ? `${message.customType}:${details["jobId"]}:${details["messageId"]}`
    : undefined;
}

function key(message: JobMessage): string {
  const found = keyOf(message);
  if (found === undefined) {
    throw new Error(`Unrecognized job message: ${message.customType}`);
  }
  return found;
}

function spawned(entry: SessionEntry, jobId: string): boolean {
  return (
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    entry.message.toolCallId === jobId
  );
}

/** Where this message belongs. Check it right before appending, with no await between. */
function placement(session: SessionBranches, message: JobMessage): Placement {
  const branch = session.getBranch();
  const jobId = message.details.jobId;
  const update =
    message.customType === JobMessageKinds.SUBAGENT_NOTICE
      ? key(message)
      : undefined;
  const landed = branch.some((entry) =>
    update === undefined
      ? resultJobIdOf(entry) === jobId
      : entry.type === "custom_message" &&
        entry.customType === message.customType &&
        keyOf(entry) === update
  );
  if (landed) {
    return "landed";
  }
  const away =
    !branch.some((entry) => spawned(entry, jobId)) &&
    session.getEntries().some((entry) => spawned(entry, jobId));
  return away ? "elsewhere" : "due";
}

export const JobMessage = {
  key,
  keyOf,
  placement,
  resultDetails,
  resultJobIdOf,
};
