import type { JobResultMessage } from "./JobMessage";
import type { JobKind } from "./JobMessageKinds";

export type JobIdentity = {
  readonly jobId: string;
  readonly handle: string;
};

export type JobUsage = {
  readonly turns: number;
  readonly cost: number;
  readonly contextTokens?: number | undefined;
  readonly contextWindow?: number | undefined;
  readonly activity?: { readonly label: string; readonly since: number };
  readonly background?: readonly {
    readonly handle: string;
    readonly title: string;
    readonly startedAt: number;
  }[];
  readonly waitingForReply?: boolean | undefined;
};

export type StoppedBy = "user" | "agent";
export type JobStop = { readonly by: StoppedBy; readonly reason?: string };

export type JobOutcome<T> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: unknown };

export type JobEnd = {
  readonly stop: JobStop | undefined;
  /** The parent's other running jobs, by handle. */
  readonly stillRunning: readonly string[];
};

export type JobStatus = JobIdentity & {
  readonly elapsedMs: number;
  readonly stopping: boolean;
};

export type JobWorker<T> = {
  readonly kind: JobKind;
  readonly title: string;
  readonly startedAt?: number;
  readonly settled: Promise<T>;
  readonly stop: () => void | Promise<void>;
  readonly steer?: (message: string) => void | Promise<void>;
  readonly usage?: () => JobUsage;
  readonly detail: (status: JobStatus) => string;
  readonly result: (
    job: JobIdentity,
    end: JobEnd & { readonly outcome: JobOutcome<T> }
  ) => JobResultMessage;
};
