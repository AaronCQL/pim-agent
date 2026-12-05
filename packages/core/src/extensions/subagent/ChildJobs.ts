import type { AgentSession } from "@earendil-works/pi-coding-agent";

import { JobMessage, type Placement } from "../../jobs/JobMessage";
import type { JobDelivery, Jobs } from "../../jobs/Jobs";

/**
 * A child's background jobs. Their results go into the child like a parent's: an idle child gets a
 * turn, a busy one takes them at its next boundary (the `_jobs` extension). The child's run is over
 * only when `settle` finds nothing running, held, or mid-turn.
 */
export class ChildJobs {
  private readonly id: string;
  private readonly detach: () => void;
  /** Turns started outside the run's own prompts: a delivered result, a steer while waiting. */
  private readonly turns = new Set<Promise<unknown>>();
  private waiting = false;

  public constructor(
    private readonly jobs: Jobs,
    private readonly session: AgentSession
  ) {
    this.id = session.sessionId;
    this.detach = jobs.attach(this.id, (delivery) => this.deliver(delivery));
  }

  /** False when nothing was left to wait for; otherwise waits until nothing is, or `signal` aborts. */
  public async settle(signal: AbortSignal): Promise<boolean> {
    if (!this.busy()) {
      return false;
    }
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.waiting = true;
    try {
      while (this.busy() && !signal.aborted) {
        await Promise.race([
          aborted,
          Promise.allSettled([this.jobs.idle(this.id), ...this.turns]),
        ]);
      }
    } finally {
      this.waiting = false;
    }
    return true;
  }

  /** While the child waits on a job, a steer starts its own turn; otherwise it joins the run in flight. */
  public steer(message: string): boolean {
    if (!this.waiting || this.session.isStreaming) {
      return false;
    }
    this.track(this.session.sendUserMessage(message, { deliverAs: "steer" }));
    return true;
  }

  /** Stops what is still running; a stopped child's results are dropped, not delivered. */
  public async close(): Promise<void> {
    this.detach();
    await this.jobs.stopAll(this.id, { by: "agent" });
  }

  private busy(): boolean {
    return (
      this.turns.size > 0 ||
      this.jobs.hasRunning(this.id) ||
      this.jobs.hasPending(this.id)
    );
  }

  private async deliver(delivery: JobDelivery): Promise<Placement> {
    const manager = this.session.sessionManager;
    if (this.session.isStreaming) {
      return "due";
    }
    if (delivery.due(manager)) {
      await this.track(
        this.session.sendCustomMessage<JobMessage["details"]>(
          delivery.message,
          { triggerTurn: delivery.wake }
        )
      );
    }
    return JobMessage.placement(manager, delivery.message);
  }

  private track<T>(turn: Promise<T>): Promise<T> {
    const tracked = turn.finally(() => {
      this.turns.delete(tracked);
    });
    this.turns.add(tracked);
    // A failed turn shows in the child's own events; the run reads them, not this promise.
    tracked.catch(() => {});
    return tracked;
  }
}
