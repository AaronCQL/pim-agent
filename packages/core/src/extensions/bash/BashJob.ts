import { JobLine } from "../../jobs/JobLine";
import type { JobResultMessage, JobUpdate } from "../../jobs/JobMessage";
import { JobMessageKinds } from "../../jobs/JobMessageKinds";
import type { SendJobUpdate } from "../../jobs/Jobs";
import type { JobIdentity, JobWorker } from "../../jobs/JobWorker";
import { Errors } from "../../shared/Errors";
import { Format } from "../../shared/Format";
import { Json } from "../../shared/Json";
import type { ProcOwner } from "../../shared/Proc";
import { detailsOf, formatResult } from "./format";
import type { RunningBash } from "./run";
import {
  type BashCommandResult,
  type BashDetails,
  LONG_RUN_MS,
} from "./schema";

const KIND = "bash";
const LIMIT = 8;
const NOTICE_COMMAND_CHARS = 200;

type Logs = {
  readonly stdoutPath: string | null;
  readonly stderrPath: string | null;
};
export type BashJobLogs = Logs;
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
export type BashNoticeDetails = Identity & {
  readonly messageId: string;
  readonly runningMs: number;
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

function notice(job: Identity, run: RunningBash): JobUpdate {
  const runningMs = Date.now() - run.startedAt;
  const output = run.preview();
  return {
    customType: JobMessageKinds.BASH_NOTICE,
    content: [
      `[bash job ${job.handle} still running after ${Format.formatElapsed(runningMs)}]`,
      `Command: ${JobLine.oneLine(job.command).slice(0, NOTICE_COMMAND_CHARS).toWellFormed()}`,
      ...logLines(run),
      ...(output.length === 0
        ? ["No output so far."]
        : ["Latest output:", ...output]),
      `If this is expected, keep waiting as before: the result still arrives on its own. If it is stuck, for example on a password or other input nobody will give, stop it with \`kill -- -${run.pgid}\` and carry on without it. This is the only reminder.`,
    ].join("\n"),
    display: true,
    details: {
      jobId: job.jobId,
      handle: job.handle,
      command: job.command,
      messageId: crypto.randomUUID(),
      runningMs,
    },
  };
}

/** Tells the job's owner once if it runs long. Returns the cancel, which also withdraws an undelivered notice. */
function watchLongRun(
  command: string,
  run: RunningBash,
  send: SendJobUpdate
): () => void {
  let withdraw: (() => void) | undefined;
  const timer = setTimeout(() => {
    withdraw = send((job) => notice({ ...job, command }, run));
  }, LONG_RUN_MS);
  return () => {
    clearTimeout(timer);
    withdraw?.();
  };
}

function of(
  command: string,
  run: RunningBash,
  timeoutMs: number,
  send: SendJobUpdate
): JobWorker<BashCommandResult> {
  const cancelNotice = watchLongRun(command, run, send);
  void run.settled.then(cancelNotice, cancelNotice);
  return {
    kind: KIND,
    title: command,
    startedAt: run.startedAt,
    settled: run.settled,
    stop: () => {
      cancelNotice();
      run.stop();
    },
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

function noticeDetails(message: {
  readonly customType: string;
  readonly details?: unknown;
}): BashNoticeDetails | undefined {
  const details = Json.asRecord(message.details);
  return message.customType === JobMessageKinds.BASH_NOTICE &&
    typeof details?.["jobId"] === "string" &&
    typeof details["handle"] === "string" &&
    typeof details["command"] === "string" &&
    typeof details["messageId"] === "string" &&
    typeof details["runningMs"] === "number"
    ? (details as BashNoticeDetails)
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
  noticeDetails,
  isError,
} as const;
