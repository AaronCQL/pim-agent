import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { assembleEvidence, renderEvidence, stalenessMinutes } from "./evidence";
import { summarizeLeftoff } from "./summarize";

// Session continuity for the human: when a session is resumed after a long
// break, show a short "where you left off" panel distilled by a cheap model
// from mechanically assembled evidence. This is continuity, not memory —
// nothing is injected into the agent's context, nothing persists beyond the
// panel itself. The goldfish problem belongs to the user, not the agent:
// pi's compaction already handles the agent side.

const STALE_THRESHOLD_MINUTES = 90;

function notesDir(): string {
  return join(process.env.HOME ?? "~", ".pi", "notes");
}

async function readNotes(sessionId: string): Promise<string[]> {
  try {
    const file = Bun.file(join(notesDir(), `${sessionId}.md`));
    if (!(await file.exists())) {
      return [];
    }
    const text = await file.text();
    return text.split("\n").filter((line) => line.trim().length > 0);
  } catch {
    return [];
  }
}

type EntryLike = Parameters<typeof assembleEvidence>[0][number];

export default function leftoff(pi: ExtensionAPI): void {
  let summaryLines: string[] = [];
  let panelShown = false;

  function renderPanel(ctx: ExtensionContext): void {
    if (!ctx.hasUI) {
      return;
    }
    if (!panelShown || summaryLines.length === 0) {
      ctx.ui.setWidget("leftoff-panel", undefined);
      return;
    }
    const theme = ctx.ui.theme;
    ctx.ui.setWidget("leftoff-panel", [
      theme.fg("dim", "── where you left off · /leftoff to recall ──"),
      ...summaryLines.map((line) => theme.fg("text", ` ${line}`)),
    ]);
  }

  pi.on("session_start", async (event, ctx) => {
    summaryLines = [];
    panelShown = false;
    if (!ctx.hasUI) {
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reason = (event as any)?.reason as string | undefined;
    const entries = ctx.sessionManager.getEntries() as unknown as EntryLike[];
    // Pi fires "resume" only for in-app session switches (/resume); resuming
    // through the CLI (--session/-c) still arrives as "startup" — which is
    // how users actually return to old sessions. Both count, distinguished
    // from genuinely new sessions by whether entries already exist. "new",
    // "reload", and "fork" never qualify.
    const countsAsResume =
      reason === "resume" || (reason === "startup" && entries.length > 1);
    if (!countsAsResume) {
      return;
    }
    // The mechanical gate decides everything: fresh sessions need no recap,
    // and a user who stepped away for minutes still remembers.
    if (stalenessMinutes(entries) < STALE_THRESHOLD_MINUTES) {
      return;
    }
    const userPromptCount = entries.filter(
      (entry) => entry.type === "message" && entry.message?.role === "user"
    ).length;
    if (userPromptCount === 0) {
      return;
    }

    const sessionId = ctx.sessionManager.getSessionId() ?? "";
    const notes = await readNotes(sessionId);
    const evidence = assembleEvidence(entries, notes);
    const lines = await summarizeLeftoff(renderEvidence(evidence), ctx);
    if (lines.length > 0) {
      summaryLines = lines;
      panelShown = true;
      renderPanel(ctx);
    }
  });

  // Submitting anything means the user is back at work.
  pi.on("input", (_event, ctx) => {
    if (panelShown) {
      panelShown = false;
      renderPanel(ctx);
    }
    return { action: "continue" };
  });

  pi.registerCommand("leftoff", {
    description:
      "Recall the where-you-left-off summary for this session: /leftoff",
    handler: async (_args: string, ctx: ExtensionContext) => {
      if (summaryLines.length === 0) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            "No summary was generated for this session — it either is not a stale resume or nothing was worth recapping.",
            "info"
          );
        }
        return;
      }
      panelShown = !panelShown;
      renderPanel(ctx);
    },
  });
}
