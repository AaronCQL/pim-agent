import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { Json } from "../shared/Json";
import { Timers, type Every } from "../shared/Timers";
import { JobLine } from "./JobLine";
import {
  JobMessage,
  type JobResultMessage,
  type Placement,
  type SessionBranches,
} from "./JobMessage";
import { JobMessageKinds, type JobKind } from "./JobMessageKinds";
import type {
  JobEnd,
  JobIdentity,
  JobOutcome,
  JobStatus,
  JobStop,
  JobUsage,
  JobWorker,
  StoppedBy,
} from "./JobWorker";

/** Plain data, so a wire protocol can carry it verbatim. */
export type JobView = {
  /** The spawning tool call's id. */
  readonly id: string;
  /** Short name in its session, `S3` or `B3`. */
  readonly handle: string;
  readonly kind: JobKind;
  readonly title: string;
  readonly latestLine?: string;
  /** Epoch ms. */
  readonly startedAt: number;
} & Partial<JobUsage>;

/** A job's message, held until it is on the parent's branch. A user stop can clear `wake`, and the job's result replace its notice, while a delivery waits, so read `wake` and `due` when appending. */
export type JobDelivery = {
  readonly message: JobMessage;
  readonly wake: boolean;
  /** Still held, and `JobMessage.placement` says it is due on `session`. Check it right before appending, with no await between. */
  readonly due: (session: SessionBranches) => boolean;
};

/** Appends only while the parent is idle, and only a message `JobDelivery.due` says is due right before it; a busy parent's turn boundary takes the message instead. Until it settles, it alone may append that message. Resolves to the message's placement afterwards: `due` means try again later. */
export type JobDeliverer = (delivery: JobDelivery) => Promise<Placement>;

export type JobSpec<T> = {
  readonly callId: string;
  /** The highest handle number the parent's session already holds. */
  readonly lastHandle: number;
  /** Starts the worker; it calls `onChange` on state or usage changes. */
  readonly start: (onChange: () => void) => JobWorker<T>;
};

export type JobsListener = (jobs: readonly JobView[]) => void;

export type JobScope = {
  readonly kind: JobKind;
  readonly missing: (ref: string, hint: string) => string;
};

type Job = JobIdentity & {
  readonly startedAt: number;
  readonly worker: Omit<JobWorker<never>, "settled" | "result">;
  readonly settled: PromiseWithResolvers<JobResultMessage>;
  readonly abandon: () => JobResultMessage;
  latestLine: string | undefined;
  stop: JobStop | undefined;
  result: JobResultMessage | undefined;
};

/** At most one per job: its result replaces its notice. */
type Pending = JobDelivery & {
  wake: boolean;
  delivering: boolean;
  /** A flush came while it was delivering. */
  again: boolean;
  /** Last seen with its spawn on another branch. */
  away: boolean;
};

type Parent = {
  readonly running: Map<string, Job>;
  readonly pending: Map<string, Pending>;
  readonly listeners: Set<JobsListener>;
  deliverer: JobDeliverer | undefined;
  stopTailTick: (() => void) | undefined;
};

export type JobsOptions = {
  readonly now?: () => number;
  readonly every?: Every;
  /** How long a stop waits for a worker, and shutdown for deliveries; defaults to a few seconds. */
  readonly grace?: () => Promise<void>;
};

function dueIn(parent: Parent): boolean {
  return parent.pending.values().some((item) => !item.away);
}

async function signalStop(job: Job): Promise<void> {
  try {
    await job.worker.stop();
  } catch (err) {
    console.warn(`[jobs] stopping job ${job.jobId} failed:`, err);
  }
}

/** Background jobs for every session in the process, keyed by parent session id. */
export class Jobs {
  /** The clock `JobView.startedAt` is read from. */
  public readonly now: () => number;
  private readonly parents = new Map<string, Parent>();
  private acceptingJobs = true;
  private readonly every: Every;
  private readonly grace: () => Promise<void>;
  /** Woken whenever a held message leaves. */
  private readonly drainWaiters = new Set<() => void>();

  public constructor(options: JobsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.every = options.every ?? Timers.every;
    this.grace = options.grace ?? Timers.grace;
  }

  /** The highest handle in the parent's recorded spawn results for this kind, across branches. */
  public static lastHandle(
    entries: readonly SessionEntry[],
    jobKind: JobKind
  ): number {
    let last = 0;
    for (const entry of entries) {
      if (
        entry.type !== "message" ||
        entry.message.role !== "toolResult" ||
        entry.message.isError
      ) {
        continue;
      }
      const { toolName, details: value } = entry.message;
      if (
        !JobMessageKinds.kinds.some(
          (kind) =>
            kind.role === "result" &&
            kind.kind === jobKind &&
            kind.spawnTool === toolName
        )
      ) {
        continue;
      }
      const details = Json.asRecord(value);
      if (
        details?.["action"] === "spawn" &&
        typeof details["jobId"] === "string" &&
        typeof details["handle"] === "string"
      ) {
        last = Math.max(last, JobLine.handleNumber(details["handle"], jobKind));
      }
    }
    return last;
  }

  public get accepting(): boolean {
    return this.acceptingJobs;
  }

  /** Throws when `spec.callId` is already a job of this parent, or when `start` does. */
  public spawn<T>(parentSessionId: string, spec: JobSpec<T>): JobView {
    if (!this.acceptingJobs) {
      throw new Error("The jobs host is shutting down.");
    }
    if (this.has(parentSessionId, spec.callId)) {
      throw new Error(`job ${spec.callId} already exists`);
    }
    const parent = this.parentFor(parentSessionId);
    const worker = spec.start(() => this.changed(parentSessionId, spec.callId));
    const kind = worker.kind;
    const taken = [
      spec.lastHandle,
      ...[...parent.running.values()].map((job) =>
        JobLine.handleNumber(job.handle, kind)
      ),
      ...[...parent.pending.values()].map((item) =>
        JobLine.handleNumber(item.message.details.handle, kind)
      ),
    ];
    const identity = {
      jobId: spec.callId,
      handle: `${JobLine.HANDLE_PREFIX[kind]}${Math.max(...taken) + 1}`,
    };
    const finish = (outcome: JobOutcome<T>): JobResultMessage =>
      this.finish(parentSessionId, job, (end) =>
        worker.result(identity, { ...end, outcome })
      );
    const job: Job = {
      ...identity,
      startedAt: worker.startedAt ?? this.now(),
      worker,
      settled: Promise.withResolvers(),
      latestLine: worker.latestLine?.(),
      stop: undefined,
      result: undefined,
      abandon: () =>
        finish({ ok: false, error: new Error("the job did not stop in time") }),
    };
    parent.running.set(job.jobId, job);
    if (worker.latestLine && !parent.stopTailTick) {
      parent.stopTailTick = this.every(1000, () =>
        this.refreshTails(parentSessionId, parent)
      );
    }
    void worker.settled.then(
      (result) => finish({ ok: true, result }),
      (error: unknown) => finish({ ok: false, error })
    );
    this.emit(parentSessionId);
    return this.view(job);
  }

  /** Running jobs, oldest first. */
  public list(parentSessionId: string, kind?: JobKind): readonly JobView[] {
    return this.runningJobs(parentSessionId, kind).map((job) => this.view(job));
  }

  /** How many jobs are running, without building their views. */
  public count(parentSessionId: string, kind?: JobKind): number {
    const running = this.parents.get(parentSessionId)?.running;
    return kind === undefined
      ? (running?.size ?? 0)
      : (running
          ?.values()
          .filter((job) => job.worker.kind === kind)
          .reduce((count) => count + 1, 0) ?? 0);
  }

  public hasRunning(parentSessionId: string, kind?: JobKind): boolean {
    if (kind === undefined) {
      return this.count(parentSessionId) > 0;
    }
    return (
      this.parents
        .get(parentSessionId)
        ?.running.values()
        .some((job) => job.worker.kind === kind) ?? false
    );
  }

  /** Every parent session with a job running, whichever host it belongs to. */
  public runningSessions(): readonly string[] {
    return [...this.parents]
      .filter(([, parent]) => parent.running.size > 0)
      .map(([id]) => id);
  }

  /** A job's message is not on the parent's branch yet. */
  public hasPending(parentSessionId: string): boolean {
    return (this.parents.get(parentSessionId)?.pending.size ?? 0) > 0;
  }

  /** A held message belongs on the parent's current branch, as far as anyone has looked. */
  public hasDue(parentSessionId: string): boolean {
    const parent = this.parents.get(parentSessionId);
    return parent !== undefined && dueIn(parent);
  }

  /** Running, or finished with its result not yet on the branch. */
  public has(parentSessionId: string, id: string): boolean {
    const parent = this.parents.get(parentSessionId);
    return (
      parent !== undefined && (parent.running.has(id) || parent.pending.has(id))
    );
  }

  public subscribe(
    parentSessionId: string,
    listener: JobsListener
  ): () => void {
    const parent = this.parentFor(parentSessionId);
    parent.listeners.add(listener);
    return () => {
      parent.listeners.delete(listener);
      this.prune(parentSessionId);
    };
  }

  /** The running job `ref` names, by handle or by id. Throws when none does. */
  public resolve(
    parentSessionId: string,
    ref: string,
    scope?: JobScope
  ): JobView {
    return this.view(this.find(parentSessionId, ref, scope));
  }

  /** The job `ref` names, in detail, for the model. */
  public peek(parentSessionId: string, ref: string, scope?: JobScope): string {
    const job = this.find(parentSessionId, ref, scope);
    return job.worker.detail(this.status(job));
  }

  /** Stops the job `ref` names. Agent stops return their result only here; user stops also queue it. Bounded by the grace period. */
  public async stop(
    parentSessionId: string,
    ref: string,
    stop: JobStop,
    scope?: JobScope
  ): Promise<JobResultMessage> {
    const job = this.find(parentSessionId, ref, scope);
    if (stop.by === "user") {
      this.silence(parentSessionId);
    }
    const [result] = await this.stopJobs([job], stop);
    return result!;
  }

  /** Resolves to how many jobs it stopped. A user stop also keeps every held message from waking the parent. */
  public async stopAll(
    parentSessionId: string,
    stop: { readonly by: StoppedBy }
  ): Promise<number> {
    if (stop.by === "user") {
      this.silence(parentSessionId);
    }
    const jobs = this.runningJobs(parentSessionId);
    await this.stopJobs(jobs, stop);
    return jobs.length;
  }

  /** Stops every job and waits, until the grace runs out, for the messages attached parents have due to land. */
  public async stopEverything(): Promise<void> {
    this.acceptingJobs = false;
    const stopped = Promise.all(
      [...this.parents.keys()].map((id) => this.stopAll(id, { by: "user" }))
    );
    await Promise.race([stopped.then(() => this.drained()), this.grace()]);
  }

  /** Resolves to the job it steered. */
  public async steer(
    parentSessionId: string,
    ref: string,
    message: string,
    scope?: JobScope
  ): Promise<JobView> {
    const job = this.find(parentSessionId, ref, scope);
    if (job.stop !== undefined) {
      throw new Error(
        `job ${job.handle} is being stopped and can no longer be steered`
      );
    }
    if (job.worker.steer === undefined) {
      throw new Error(
        `job ${job.handle} (${job.worker.kind}) does not support steering`
      );
    }
    await job.worker.steer(message);
    return this.view(job);
  }

  /** One deliverer per parent; attaching retries the held messages. */
  public attach(parentSessionId: string, deliverer: JobDeliverer): () => void {
    const parent = this.parentFor(parentSessionId);
    parent.deliverer = deliverer;
    this.flush(parentSessionId);
    return () => {
      if (parent.deliverer === deliverer) {
        parent.deliverer = undefined;
        this.prune(parentSessionId);
        this.drainChanged();
      }
    };
  }

  /** Hands every held message to the attached deliverer; one already on its way is retried if it comes back deferred. */
  public flush(parentSessionId: string): void {
    for (const item of this.parents.get(parentSessionId)?.pending.values() ??
      []) {
      this.deliver(parentSessionId, item);
    }
  }

  /** Held messages for a turn boundary to append: those `place` says are due, except one a deliverer is appending. Drops those already landed. */
  public due(
    parentSessionId: string,
    place: (message: JobMessage) => Placement
  ): readonly JobDelivery[] {
    const parent = this.parents.get(parentSessionId);
    const due: JobDelivery[] = [];
    for (const item of parent?.pending.values() ?? []) {
      const where = place(item.message);
      this.apply(parentSessionId, item, where);
      if (where === "due" && !item.delivering) {
        due.push(item);
      }
    }
    return due;
  }

  /** Holds a result rebuilt outside the registry, unless this job is already known. Never wakes. */
  public recover(parentSessionId: string, result: JobResultMessage): void {
    if (this.has(parentSessionId, result.details.jobId)) {
      return;
    }
    this.hold(parentSessionId, result, false);
  }

  private deliver(parentSessionId: string, item: Pending): void {
    const jobId = item.message.details.jobId;
    const deliverer = this.parents.get(parentSessionId)?.deliverer;
    if (deliverer === undefined || !this.holds(parentSessionId, item)) {
      return;
    }
    if (item.delivering) {
      item.again = true;
      return;
    }
    item.delivering = true;
    item.again = false;
    void (async () => {
      let where: Placement = "due";
      try {
        where = await deliverer(item);
      } catch (err) {
        console.warn(`[jobs] delivering job ${jobId} failed:`, err);
      } finally {
        item.delivering = false;
      }
      this.apply(parentSessionId, item, where);
      if (where !== "landed" && item.again) {
        this.deliver(parentSessionId, item);
      }
    })();
  }

  private find(parentSessionId: string, ref: string, scope?: JobScope): Job {
    const running = this.runningJobs(parentSessionId, scope?.kind);
    const found =
      running.find((job) => job.handle === ref) ??
      running.find((job) => job.jobId === ref);
    if (found === undefined) {
      const hint =
        running.length === 0
          ? "No jobs are running."
          : `Running: ${running.map((job) => job.handle).join(", ")}.`;
      throw new Error(
        scope?.missing(ref, hint) ??
          `No running job with handle or id "${ref}". ${hint}`
      );
    }
    return found;
  }

  private silence(parentSessionId: string): void {
    for (const item of this.parents.get(parentSessionId)?.pending.values() ??
      []) {
      item.wake = false;
    }
  }

  /** Waits for each worker to settle, but past the grace finishes it as stopped without it. */
  private async stopJobs(
    jobs: readonly Job[],
    stop: JobStop
  ): Promise<readonly JobResultMessage[]> {
    if (jobs.length === 0) {
      return [];
    }
    for (const job of jobs) {
      job.stop ??= stop;
      void signalStop(job);
    }
    const abandon = this.grace().then(() => jobs.map((job) => job.abandon()));
    return await Promise.race([
      Promise.all(jobs.map((job) => job.settled.promise)),
      abandon,
    ]);
  }

  /** Idempotent: a worker abandoned past the grace may still settle later. */
  private finish(
    parentSessionId: string,
    job: Job,
    build: (end: JobEnd) => JobResultMessage
  ): JobResultMessage {
    if (job.result !== undefined) {
      return job.result;
    }
    const parent = this.parentFor(parentSessionId);
    parent.running.delete(job.jobId);
    if (
      !parent.running
        .values()
        .some((job) => job.worker.latestLine !== undefined)
    ) {
      parent.stopTailTick?.();
      parent.stopTailTick = undefined;
    }
    const result = build({
      stop: job.stop,
      stillRunning: [...parent.running.values()]
        .filter((other) => other.stop === undefined)
        .map((other) => other.handle),
    });
    job.result = result;
    job.settled.resolve(result);
    if (job.stop?.by === "agent") {
      parent.pending.delete(job.jobId);
      this.prune(parentSessionId);
      this.drainChanged();
    } else {
      this.hold(parentSessionId, result, job.stop === undefined);
    }
    this.emit(parentSessionId);
    return result;
  }

  private changed(parentSessionId: string, jobId: string): void {
    const job = this.parents.get(parentSessionId)?.running.get(jobId);
    if (job !== undefined && job.stop === undefined) {
      const notice = job.worker.notice?.(this.status(job));
      if (notice !== undefined) {
        this.hold(parentSessionId, notice, true);
      }
    }
    this.emit(parentSessionId);
  }

  /** Replaces the job's held notice, if any. */
  private hold(
    parentSessionId: string,
    message: JobMessage,
    wake: boolean
  ): void {
    const item: Pending = {
      message,
      wake,
      due: (session) =>
        this.holds(parentSessionId, item) &&
        JobMessage.placement(session, message) === "due",
      delivering: false,
      again: false,
      away: false,
    };
    this.parentFor(parentSessionId).pending.set(message.details.jobId, item);
    this.flush(parentSessionId);
  }

  /** The job's held message is still this one. */
  private holds(parentSessionId: string, item: Pending): boolean {
    return (
      this.parents
        .get(parentSessionId)
        ?.pending.get(item.message.details.jobId) === item
    );
  }

  /** Settles a landed message; otherwise records whether its spawn is on another branch. Ignores a replaced one. */
  private apply(
    parentSessionId: string,
    item: Pending,
    where: Placement
  ): void {
    if (!this.holds(parentSessionId, item)) {
      return;
    }
    const jobId = item.message.details.jobId;
    if (where === "landed") {
      this.parentFor(parentSessionId).pending.delete(jobId);
      this.prune(parentSessionId);
      this.drainChanged();
      return;
    }
    const away = where === "elsewhere";
    if (item.away !== away) {
      item.away = away;
      this.drainChanged();
    }
  }

  private drainChanged(): void {
    for (const waiter of this.drainWaiters) {
      waiter();
    }
    this.drainWaiters.clear();
  }

  /** Until no parent with a deliverer has a message due. */
  private async drained(): Promise<void> {
    while (
      [...this.parents.values()].some(
        (parent) => parent.deliverer !== undefined && dueIn(parent)
      )
    ) {
      const changed = Promise.withResolvers<void>();
      this.drainWaiters.add(changed.resolve);
      await changed.promise;
    }
  }

  private refreshTails(parentSessionId: string, parent: Parent): void {
    let changed = false;
    for (const job of parent.running.values()) {
      const line = job.worker.latestLine?.();
      if (line !== job.latestLine) {
        job.latestLine = line;
        changed = true;
      }
    }
    if (changed) {
      this.emit(parentSessionId);
    }
  }

  private emit(parentSessionId: string): void {
    const parent = this.parents.get(parentSessionId);
    if (parent === undefined || parent.listeners.size === 0) {
      return;
    }
    const jobs = this.list(parentSessionId);
    for (const listener of parent.listeners) {
      try {
        listener(jobs);
      } catch (err) {
        console.warn("[jobs] listener failed:", err);
      }
    }
  }

  private status(job: Job): JobStatus {
    return {
      jobId: job.jobId,
      handle: job.handle,
      elapsedMs: this.now() - job.startedAt,
      stopping: job.stop !== undefined,
    };
  }

  private view(job: Job): JobView {
    return {
      id: job.jobId,
      handle: job.handle,
      kind: job.worker.kind,
      title: job.worker.title,
      startedAt: job.startedAt,
      ...(job.latestLine === undefined ? {} : { latestLine: job.latestLine }),
      ...job.worker.usage?.(),
    };
  }

  private runningJobs(parentSessionId: string, kind?: JobKind): readonly Job[] {
    const jobs = [
      ...(this.parents.get(parentSessionId)?.running.values() ?? []),
    ];
    return kind === undefined
      ? jobs
      : jobs.filter((job) => job.worker.kind === kind);
  }

  private parentFor(parentSessionId: string): Parent {
    let parent = this.parents.get(parentSessionId);
    if (parent === undefined) {
      parent = {
        running: new Map(),
        pending: new Map(),
        listeners: new Set(),
        deliverer: undefined,
        stopTailTick: undefined,
      };
      this.parents.set(parentSessionId, parent);
    }
    return parent;
  }

  private prune(parentSessionId: string): void {
    const parent = this.parents.get(parentSessionId);
    if (
      parent !== undefined &&
      parent.running.size === 0 &&
      parent.pending.size === 0 &&
      parent.listeners.size === 0 &&
      parent.deliverer === undefined
    ) {
      this.parents.delete(parentSessionId);
    }
  }
}
