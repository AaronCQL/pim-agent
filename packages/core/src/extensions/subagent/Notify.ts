import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { SendJobUpdate } from "../../jobs/Jobs";
import { Sleep } from "../../jobs/Sleep";
import { Tools } from "../../shared/Tools";
import { SubagentNotice } from "./SubagentNotice";

const REPLY_TIMEOUT_MS = 5 * 60 * 1000;
const UNANSWERED =
  "Unanswered after five minutes. Silence is not approval. Continue only independent work or report the blocker. Do not poll.";

/** One per child. A reply is consumed here, never queued again as a user steer. */
export class Notify {
  public static readonly TOOL = "notify";
  private pending: PromiseWithResolvers<string> | undefined;

  public constructor(
    private readonly send: SendJobUpdate,
    private readonly onChange: () => void
  ) {}

  public get waiting(): boolean {
    return this.pending !== undefined;
  }

  public reply(message: string): boolean {
    if (!this.pending) {
      return false;
    }
    this.pending.resolve(message);
    this.clear();
    return true;
  }

  public cancel(): void {
    if (this.pending) {
      this.pending.reject(new Error("Waiting for a reply was cancelled."));
      this.clear();
    }
  }

  public register(pi: ExtensionAPI): void {
    const hasDirectSteer = Sleep.watchSteers(pi);
    Tools.register(pi, {
      name: Notify.TOOL,
      label: "Notify parent",
      description:
        "Send your parent agent an actionable update, e.g. when a change is ready for review while tests run. Skip routine progress. Set waitForReply only for a blocking question: wait up to five minutes for the parent's next steer. Silence is not approval. Don't poll. Your final answer is delivered automatically.",
      parameters: Type.Object({
        message: Type.String({ minLength: 1, pattern: "\\S" }),
        waitForReply: Type.Optional(Type.Boolean()),
      }),
      executionMode: "sequential",
      execute: async (
        _id,
        { message, waitForReply = false },
        signal,
        _update,
        ctx
      ) => {
        signal?.throwIfAborted();
        const post = () =>
          this.send((job) => SubagentNotice.of(job, message, waitForReply));
        if (!waitForReply) {
          post();
          return {
            content: [{ type: "text", text: "Sent to parent." }],
            details: {},
          };
        }
        if (this.pending) {
          throw new Error("Already waiting for the parent's reply.");
        }
        if (hasDirectSteer() || ctx.hasPendingMessages?.()) {
          return {
            content: [
              {
                type: "text",
                text: "Question not sent: input is already queued. Read it before deciding what to do next.",
              },
            ],
            details: {},
          };
        }
        const reply = Promise.withResolvers<string>();
        this.pending = reply;
        const abort = () => {
          if (this.pending === reply) {
            this.cancel();
          }
        };
        signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => {
          if (this.pending === reply) {
            this.reply(UNANSWERED);
          }
        }, REPLY_TIMEOUT_MS);
        let retract: (() => void) | undefined;
        try {
          retract = post();
          return {
            content: [{ type: "text", text: await reply.promise }],
            details: {},
          };
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (this.pending === reply) {
            this.clear();
          }
          retract?.();
        }
      },
    });
  }

  private clear(): void {
    this.pending = undefined;
    this.onChange();
  }
}
