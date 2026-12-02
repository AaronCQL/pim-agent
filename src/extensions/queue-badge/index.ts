import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { QueueLine } from "../../shared/QueueLine";

// Steering visibility: typing guidance while the agent is mid-turn goes
// into pi's queue silently — the user can't tell whether their message
// landed or vanished. The input event fires for every submission, so the
// count here is mechanical truth: anything submitted while the agent is
// streaming is by definition queued. agent_end fires only after the queue
// fully drains (pi's contract), making it the correct reset point.

export default function queueBadge(pi: ExtensionAPI): void {
  let streaming = false;

  pi.on("input", (event, ctx) => {
    if (streaming) {
      QueueLine.increment();
    }
    return { action: "continue" };
  });

  pi.on("agent_start", () => {
    streaming = true;
    // Deliberately no reset here: pi starts a fresh agent run for queued
    // messages too, and resetting would falsely claim the queue is empty
    // while later messages are still waiting.
  });

  pi.on("agent_end", () => {
    streaming = false;
    QueueLine.reset();
  });

  pi.on("session_start", () => {
    streaming = false;
    QueueLine.reset();
  });
}
