import type {
  BoundaryResult,
  BoundaryState,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import { JobMessage } from "./JobMessage";
import type { JobKind } from "./JobMessageKinds";
import type { Jobs } from "./Jobs";
import { LongCache } from "./LongCache";

type ParentSession = ExtensionContext["sessionManager"];

type JobReconciler = {
  readonly kind: JobKind;
  readonly run: (jobs: Jobs, session: ParentSession) => Promise<void>;
};

/** A turn boundary appends the held job messages that are not on the branch yet, and continues the run if one wakes. */
function boundary(
  jobs: Jobs,
  event: BoundaryState,
  session: ParentSession
): BoundaryResult | undefined {
  if (event.outcome !== "completed") {
    return undefined;
  }
  const due = jobs.due(session.getSessionId(), (message) =>
    JobMessage.placement(session, message)
  );
  if (due.length === 0) {
    return undefined;
  }
  return {
    entries: [
      ...event.entries,
      ...due.map(({ message }) => ({
        type: "custom_message" as const,
        customType: message.customType,
        content: message.content,
        display: message.display,
        details: message.details,
      })),
    ],
    ...(due.some((delivery) => delivery.wake) ? { continue: true } : {}),
  };
}

function extension(
  jobs: Jobs,
  reconcilers: readonly JobReconciler[]
): ExtensionFactory {
  return (pi) => {
    pi.on("before_provider_request", (event, ctx) =>
      ctx.model !== undefined &&
      LongCache.supports(ctx.model) &&
      jobs.hasRunning(ctx.sessionManager.getSessionId())
        ? LongCache.extend(event.payload)
        : undefined
    );
    let reconciling = Promise.resolve();
    const reconcile = (session: ParentSession): Promise<void> => {
      reconciling = reconciling.then(async () => {
        for (const reconciler of reconcilers) {
          try {
            await reconciler.run(jobs, session);
          } catch (err) {
            console.warn(`[${reconciler.kind}] reconcile failed:`, err);
          }
        }
      });
      return reconciling;
    };

    /** Reconciles, then retries the held messages, a macrotask after the event. */
    const retry = (_event: unknown, ctx: ExtensionContext): void => {
      const session = ctx.sessionManager;
      setTimeout(() => {
        void reconcile(session).then(() => jobs.flush(session.getSessionId()));
      }, 0);
    };

    pi.on("session_start", async (_event, ctx) => {
      await reconcile(ctx.sessionManager);
    });
    pi.on("turn_end", (event, ctx) =>
      boundary(jobs, event, ctx.sessionManager)
    );
    pi.on("agent_before_settle", (event, ctx) =>
      boundary(jobs, event, ctx.sessionManager)
    );
    pi.on("agent_settled", retry);
    pi.on("session_compact", retry);
    pi.on("session_compact_failed", retry);
    pi.on("session_tree", retry);
  };
}

export const JobSession = { extension };
