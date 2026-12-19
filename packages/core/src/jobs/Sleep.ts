import type {
  EventBus,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { Format } from "../shared/Format";
import { Tools, type ToolViewInput } from "../shared/Tools";
import type { ToolView } from "../view/ViewBlock";
import type { Jobs } from "./Jobs";

type Model = ExtensionContext["model"];

const STEER = "pim:sleep:steer";
const TOOL = "sleep";
const MAX_MS = 12 * 60 * 60 * 1000;

const END_TURN_HINT =
  "To wait for it, end this turn: the job keeps running, and its result arrives on its own, starting a new turn if the session is idle. Don't sleep or poll to wait.";
const SLEEP_HINT =
  "To wait for it, call sleep: it returns as soon as the job finishes, and the job's result follows. Don't poll.";

const schema = Type.Object({
  duration_ms: Type.Integer({
    minimum: 1,
    maximum: MAX_MS,
    description: `How long to sleep in milliseconds. Must be between 1 and ${MAX_MS}.`,
  }),
});

type SleepDetails = {
  readonly durationMs: number;
  readonly elapsedMs: number;
  readonly woken: boolean;
};

/** Models that wait for a job inside their turn, as Codex trains them to with its `clock.sleep`: GPT-6.3 Astra. */
function suits(model: Model): boolean {
  return (model?.id ?? "").toLowerCase().includes("gpt-6.3-astra");
}

/** How a job's spawn result tells `model` to wait for it. */
function hint(model: Model): string {
  return suits(model) ? SLEEP_HINT : END_TURN_HINT;
}

function view({
  args,
  result,
}: ToolViewInput<typeof schema, SleepDetails>): ToolView {
  const durationMs = (args as Partial<Static<typeof schema>> | undefined)
    ?.duration_ms;
  const details = result?.details;
  return {
    label: "Sleep",
    icon: "clock",
    title: [
      {
        kind: "text",
        text:
          durationMs === undefined
            ? "..."
            : `up to ${Format.formatElapsed(durationMs)}`,
      },
      ...(details === undefined
        ? []
        : ([
            {
              kind: "text",
              tone: "muted",
              text: `${details.woken ? "woken after" : "slept"} ${Format.formatElapsed(details.elapsedMs)}`,
            },
          ] as const)),
    ],
  };
}

function notifySteer(events: EventBus, hasSteer: () => boolean): void {
  events.emit(STEER, hasSteer);
}

/** Direct child steers bypass Pi's session queue. Check the agent's live queue, not a latched wake. */
function watchSteers(pi: ExtensionAPI): () => boolean {
  let queued = () => false;
  pi.events?.on(STEER, (check) => {
    if (typeof check === "function") {
      queued = check as () => boolean;
    }
  });
  return () => queued();
}

/** Registers `sleep`, active only while the session's model `suits` it. It wakes early on a job's result or message, or a steer. */
function register(pi: ExtensionAPI, jobs: Jobs): void {
  const hasDirectSteer = watchSteers(pi);
  // Pi's hasPendingMessages counts follow-ups too. Only steers join this run.
  let steers = 0;
  const nap = (
    ctx: ExtensionContext,
    durationMs: number,
    signal: AbortSignal | undefined
  ): Promise<boolean> => {
    const sessionId = ctx.sessionManager.getSessionId();
    if (
      hasDirectSteer() ||
      (steers > 0 && ctx.hasPendingMessages()) ||
      jobs.hasDue(sessionId)
    ) {
      return Promise.resolve(true);
    }
    return new Promise((resolve, reject) => {
      const end = (): void => {
        clearTimeout(timer);
        unsubscribe();
        offSteer();
        signal?.removeEventListener("abort", aborted);
      };
      const wake = (): void => {
        end();
        resolve(true);
      };
      const aborted = (): void => {
        end();
        reject(new Error("Sleep aborted."));
      };
      const timer = setTimeout(() => {
        end();
        resolve(false);
      }, durationMs);
      const unsubscribe = jobs.subscribe(sessionId, () => {
        if (jobs.hasDue(sessionId)) {
          wake();
        }
      });
      const offSteer = pi.events.on(STEER, wake);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  };

  Tools.register(pi, {
    name: TOOL,
    label: "Sleep",
    description:
      "Pause execution for a specified duration. The sleep ends early when new input arrives for the active turn: a background job's result or message, or a message from the user. Returns the elapsed wall-clock time.",
    parameters: schema,
    defaultActive: false,
    renderShell: "self",
    effect: { kind: "readOnly" },
    executionMode: "sequential",
    async execute(_toolCallId, { duration_ms }, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error("Sleep aborted.");
      }
      const started = performance.now();
      const woken = await nap(ctx, duration_ms, signal);
      const elapsedMs = performance.now() - started;
      const details: SleepDetails = {
        durationMs: duration_ms,
        elapsedMs,
        woken,
      };
      return {
        content: [
          {
            type: "text",
            text: `Wall time: ${(elapsedMs / 1000).toFixed(4)} seconds\n${woken ? "Sleep interrupted by new input." : "Sleep completed."}`,
          },
        ],
        details,
      };
    },
    toViewModel: view,
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const active = pi.getActiveTools();
    if (active.includes(TOOL) !== suits(ctx.model)) {
      pi.setActiveTools(
        suits(ctx.model)
          ? [...active, TOOL]
          : active.filter((name) => name !== TOOL)
      );
    }
  });

  pi.on("input", (event, ctx) => {
    // A client can take back or replace the queue without delivering its messages.
    if (steers > 0 && !ctx.hasPendingMessages()) {
      steers = 0;
    }
    if (event.streamingBehavior === "steer") {
      steers++;
      // The steer reaches pi's queue only after every input handler returns.
      setTimeout(() => {
        if (steers > 0) {
          pi.events.emit(STEER, undefined);
        }
      }, 0);
    }
    return { action: "continue" };
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "user" && steers > 0) {
      steers--;
    }
  });
  pi.on("agent_end", () => {
    steers = 0;
  });
}

export const Sleep = { TOOL, suits, hint, notifySteer, watchSteers, register };
