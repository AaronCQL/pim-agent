import type { JobResultMessage } from "../../jobs/JobMessage";
import { JobMessageKinds } from "../../jobs/JobMessageKinds";
import type { JobIdentity, JobWorker } from "../../jobs/JobWorker";
import { Errors } from "../../shared/Errors";
import { Json } from "../../shared/Json";
import type { ProcOwner } from "../../shared/Proc";
import { detailsOf, formatResult } from "./format";
import type { RunningBash } from "./run";
import type { BashCommandResult, BashDetails } from "./schema";

const KIND = "bash";
const LIMIT = 8;

type Logs = {
  readonly stdoutPath: string | null;
  readonly stderrPath: string | null;
};
type Identity = JobIdentity & { readonly command: string };
export type BashSpawnDetails = Identity &
  Logs & {
    readonly action: "spawn";
    readonly owner: ProcOwner;
    readonly sessionId: string;
  };
/** What a `bash_result` row shows; `output` and `durationMs` only when the command ran to an outcome. */
export type BashResultDetails = Identity & {
  readonly state: BashJobState;
  readonly durationMs?: number;
  /** The body a foreground call shows; `content` adds the model's header and log paths. */
  readonly output?: string;
};
export type BashJobState =
  | "done"
  | "failed"
  | "timed out"
  | "stopped"
  | "interrupted";

function logLines({ stdoutPath, stderrPath }: Logs): readonly string[] {
  return [
    `stdout log: ${stdoutPath ?? "unavailable"}`,
    `stderr log: ${stderrPath ?? "unavailable"}`,
  ];
}

function fromSpawn(value: unknown): BashSpawnDetails | undefined {
  const data = Json.asRecord(value);
  const owner = Json.asRecord(data?.["owner"]);
  return data?.["action"] === "spawn" &&
    typeof data["jobId"] === "string" &&
    typeof data["handle"] === "string" &&
    typeof data["command"] === "string" &&
    typeof data["sessionId"] === "string" &&
    (data["stdoutPath"] === null || typeof data["stdoutPath"] === "string") &&
    (data["stderrPath"] === null || typeof data["stderrPath"] === "string") &&
    typeof owner?.["hostname"] === "string" &&
    typeof owner["pid"] === "number" &&
    Number.isSafeInteger(owner["pid"]) &&
    owner["pid"] > 0
    ? (data as BashSpawnDetails)
    : undefined;
}

function message(
  job: Identity,
  state: BashJobState,
  text: string,
  details?: BashDetails & { readonly output: string }
): JobResultMessage {
  return {
    customType: JobMessageKinds.BASH_RESULT,
    content: `[bash job ${job.handle} ${state}]\n${text}`,
    display: true,
    details: {
      ...details,
      jobId: job.jobId,
      handle: job.handle,
      command: job.command,
      state,
    },
  };
}

function interrupted(job: BashSpawnDetails): JobResultMessage {
  return message(
    job,
    "interrupted",
    [
      "The job's owner is gone. The command may still be running; check the logs before rerunning it.",
      ...logLines(job),
    ].join("\n")
  );
}

function of(
  command: string,
  run: RunningBash,
  timeoutMs: number
): JobWorker<BashCommandResult> {
  return {
    kind: KIND,
    title: command,
    startedAt: run.startedAt,
    settled: run.settled,
    stop: run.stop,
    latestLine: () => run.preview().findLast((line) => line.trim() !== ""),
    detail: ({ handle }) =>
      [
        `Bash job ${handle}: ${command}`,
        ...logLines(run),
        ...run.preview(),
      ].join("\n"),
    result: (identity, { stop, outcome }) => {
      const job = { ...identity, command };
      if (!outcome.ok) {
        return message(
          job,
          stop ? "stopped" : "failed",
          Errors.describe(outcome.error)
        );
      }
      const result = outcome.result;
      const state = result.timedOut
        ? "timed out"
        : result.aborted ||
            result.signal === "SIGTERM" ||
            result.signal === "SIGINT"
          ? "stopped"
          : result.exitCode === 0
            ? "done"
            : "failed";
      return message(
        job,
        state,
        formatResult(result, timeoutMs, { showLogs: true }),
        { ...detailsOf(result), output: formatResult(result, timeoutMs) }
      );
    },
  };
}

function resultDetails(message: {
  readonly customType: string;
  readonly details?: unknown;
}): BashResultDetails | undefined {
  if (message.customType !== JobMessageKinds.BASH_RESULT) {
    return undefined;
  }
  const details = Json.asRecord(message.details);
  const state = details?.["state"];
  return typeof details?.["jobId"] === "string" &&
    typeof details["handle"] === "string" &&
    typeof details["command"] === "string" &&
    (state === "done" ||
      state === "failed" ||
      state === "stopped" ||
      state === "timed out" ||
      state === "interrupted")
    ? {
        jobId: details["jobId"],
        handle: details["handle"],
        command: details["command"],
        state,
        ...(typeof details["durationMs"] === "number"
          ? { durationMs: details["durationMs"] }
          : {}),
        ...(typeof details["output"] === "string"
          ? { output: details["output"] }
          : {}),
      }
    : undefined;
}

function isError(state: BashJobState): boolean {
  return state !== "done" && state !== "stopped";
}

export const BashJob = {
  KIND,
  LIMIT,
  fromSpawn,
  logLines,
  interrupted,
  of,
  resultDetails,
  isError,
} as const;
