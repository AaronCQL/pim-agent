import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { LoopDetector, resultSignature } from "./detector";

// Detect-and-report, never block. The loop detector cannot know whether a
// repeated failure is waste or legitimate progress toward a fix, and blocking
// the wrong retry pushes the agent off a correct path — a correctness cost
// far worse than the token waste it prevents. So instead the detector:
//
//   1. annotates the tool result the agent receives, so the model itself can
//      decide to pivot (informed self-correction, zero flow disruption);
//   2. notifies the user once per loop, so a human can intervene if the
//      agent doesn't.
//
// Both carry the same evidence. If the repetition is legitimate, nothing is
// lost — the call already executed and the agent simply has extra context.
export default function loopdetect(pi: ExtensionAPI): void {
  let detector = new LoopDetector();
  let sessionEnabled = true;

  pi.on("session_start", () => {
    detector = new LoopDetector();
    sessionEnabled = true;
  });

  // A fresh user message means the world may have changed — the user fixed
  // something externally, provided new information, or explicitly asked for
  // a retry. Reporting based on pre-input evidence would mislead.
  pi.on("input", () => {
    detector.reset();
  });

  pi.on("tool_result", (event, ctx) => {
    // Nested calls (codemode children) don't appear in the transcript as
    // their own entries; including them would double-count a single logical
    // action across parent and child.
    if (event.parentToolCallId) {
      return undefined;
    }

    const sig = resultSignature(event.isError, event.content);
    detector.recordResult(event.toolName, event.input, sig);

    if (!sessionEnabled) {
      return undefined;
    }

    const detection = detector.detectAfterResult(event.toolName, event.input);
    if (!detection) {
      return undefined;
    }

    const annotation =
      `[loop detection] This exact call has now returned the same result ` +
      `${detection.occurrences} times. If nothing has changed since the first ` +
      `attempt, repeating it verbatim will keep returning this. Either something ` +
      `externally has changed, in which case proceed — or change your approach, ` +
      `or tell the user what is blocking you.`;

    if (ctx.hasUI && detector.shouldNotifyUser(event.toolName, event.input)) {
      ctx.ui.notify(
        `Loop suspected: ${event.toolName} returned the same result ${detection.occurrences} times — watch whether the agent recovers.`,
        "warning"
      );
    }

    return {
      content: [...event.content, { type: "text", text: annotation }],
    };
  });

  const commandOptions = {
    description:
      "Show loop detection state, or toggle it for this session: /loopwatch [on|off]",
    handler: async (args: string, ctx: ExtensionContext) => {
      const toggle = args.trim().split(/\s+/)[0] ?? "";
      if (toggle === "on") {
        sessionEnabled = true;
      } else if (toggle === "off") {
        sessionEnabled = false;
      }
      const message = `loopwatch: ${sessionEnabled ? "on" : "off"} (this session)`;
      if (ctx.hasUI) {
        ctx.ui.notify(message, "info");
      } else {
        console.log(message);
      }
    },
  };

  pi.registerCommand("loopwatch", commandOptions);
  pi.registerCommand("loops", commandOptions);
}
