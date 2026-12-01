import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { NextActionLine } from "../../shared/NextActionLine";
import { isChoicePoint } from "./choicepoint";
import { generateOptions } from "./options";

// Next-action quick choices. When the agent's final message reads as a
// decision point — a question, a proposal awaiting confirmation — generate
// 2-4 short reply options with a cheap-model chain and show them as a
// keyboard-accessible bar: ctrl+1..4 submits the reply immediately.
//
// Cost discipline: the choice-point test is mechanical (free); the LLM call
// only happens when it passes, which for typical coding sessions is a
// minority of turns. Options generation caps output at ~120 tokens.
const MAX_OPTIONS = 4;

export default function nextAction(pi: ExtensionAPI): void {
  // Note: pi may instantiate this extension twice (package entry plus
  // project-local scan in dev setups), so no per-instance mutable state
  // lives here — options, the offered-for fingerprint, and the highlight
  // all live in the NextActionLine bridge, the only shared memory.
  let generating = false;
  let enabled = true;
  let lastCtx: ExtensionContext | undefined;
  // Settled-runs already offered for, keyed by the tail of the transcript:
  // the same final message must not generate twice (e.g. after /reload).

  function clear(ctx: ExtensionContext): void {
    if (NextActionLine.active()) {
      NextActionLine.clear();
      if (ctx.hasUI) {
        ctx.ui.setWidget("next-action", undefined);
      }
    }
  }

  function render(ctx: ExtensionContext): void {
    if (!ctx.hasUI) {
      return;
    }
    if (!NextActionLine.active()) {
      ctx.ui.setWidget("next-action", undefined);
      return;
    }
    const theme = ctx.ui.theme;
    const highlight = NextActionLine.index();
    // Options render in the theme's plain text color — full foreground
    // contrast that adapts to light and dark themes — because muted reads
    // as decoration rather than a choice the user can act on. The cycling
    // highlight does the attention work: bold accent on the selected one.
    const line = NextActionLine.options()
      .map((opt, i) => {
        const label = `^${i + 1} ${opt}`;
        return i === highlight
          ? theme.bold(theme.fg("accent", label))
          : theme.fg("text", label);
      })
      .join(theme.fg("dim", "   "));
    ctx.ui.setWidget("next-action", [
      line + theme.fg("dim", "   (tab cycles · enter accepts)"),
    ]);
  }

  async function offer(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || generating || !enabled) {
      return;
    }
    lastCtx = ctx;
    const entries = ctx.sessionManager.getEntries();
    // Find the last assistant text — the message the user is responding to.
    let finalText = "";
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i] as {
        type: string;
        message?: {
          role: string;
          content?: ReadonlyArray<{ type: string; text?: string }>;
        };
      };
      if (entry.type === "message" && entry.message?.role === "assistant") {
        finalText = (entry.message.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n")
          .trim();
        break;
      }
    }

    if (!finalText || !isChoicePoint(finalText)) {
      return;
    }
    // Fingerprint lives in the bridge too: two instances must not both
    // generate for the same choicepoint.
    if (NextActionLine.offeredFor() === finalText) {
      return;
    }

    generating = true;
    try {
      const generated = await generateOptions(finalText, ctx);
      // A race between the two instances is harmless here: both generate
      // the same options for the same choicepoint, and the second offer()
      // simply rewrites identical bridge state.
      if (generated.length > 0) {
        NextActionLine.offer(generated.slice(0, MAX_OPTIONS), finalText);
        render(ctx);
      }
    } catch {
      // Options are a convenience — never surface generation failures.
    } finally {
      generating = false;
    }
  }

  pi.on("agent_settled", (_event, ctx) => {
    contributeCapabilities(ctx);
    void offer(ctx);
  });

  // Any user input means they're replying their own way — stale options
  // would answer the wrong question.
  pi.on("input", (_event, ctx) => {
    contributeCapabilities(ctx);
    clear(ctx);
    return { action: "continue" };
  });

  pi.on("session_start", (_event, ctx) => {
    contributeCapabilities(ctx);
    clear(ctx);
  });

  // Pi probe-instantiates extensions during loading with an unbound
  // runtime, then instantiates them again for real. Only the live instance
  // ever receives events, so capabilities are contributed from inside event
  // handlers — the probe instance's pi object would throw "runtime not
  // initialized" deep inside terminal input handling and crash the TUI.
  function contributeCapabilities(ctx: ExtensionContext): void {
    lastCtx = ctx;
    NextActionLine.setRenderTrigger(() => {
      if (lastCtx) {
        render(lastCtx);
      }
    });
    // pi's extension-facing sendUserMessage returns void (loader.js does not
    // forward the runtime promise), so there is nothing to await here.
    // The try/catch is not paranoia: a throw inside terminal input handling
    // propagates uncaught and kills the process.
    NextActionLine.setOnSend((text) => {
      try {
        void pi.sendUserMessage(text);
      } catch {
        if (lastCtx?.hasUI) {
          lastCtx.ui.setEditorText(text);
        }
      }
    });
    NextActionLine.setOnClearUi(() => {
      if (lastCtx?.hasUI) {
        lastCtx.ui.setWidget("next-action", undefined);
      }
    });
  }

  for (let i = 0; i < MAX_OPTIONS; i++) {
    const index = i;
    pi.registerShortcut(`ctrl+${index + 1}` as never, {
      description: `Submit next-action option ${index + 1}`,
      handler: async (ctx) => {
        const chosen = NextActionLine.options()[index];
        if (!chosen) {
          return;
        }
        clear(ctx);
        await pi.sendUserMessage(chosen);
      },
    });
  }

  pi.registerCommand("next-action", {
    description:
      "Show or toggle next-action quick choices: /next-action [on|off]",
    handler: async (args, ctx) => {
      const toggle = args.trim().split(/\s+/)[0] ?? "";
      if (toggle === "on") {
        enabled = true;
      } else if (toggle === "off") {
        enabled = false;
        clear(ctx);
      }
      const message = `next-action: ${enabled ? "on" : "off"} — options appear when the agent ends with a question or proposal; ctrl+1..4 answers`;
      if (ctx.hasUI) {
        ctx.ui.notify(message, "info");
      } else {
        console.log(message);
      }
    },
  });
}
