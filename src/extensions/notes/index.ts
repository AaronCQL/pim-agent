import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { NotesLine } from "../../shared/NotesLine";

// Per-session scratch notes: reminders the user writes for themselves, not
// for the model. Notes never enter session context — they live in a plain
// text file keyed by session, surface in a widget panel, with no
// bridge into the conversation at all — labels and reminders are for the
// human looking at this window, not input for the model.

function notesDir(): string {
  return join(process.env.HOME ?? "~", ".pi", "notes");
}

function notesFile(sessionId: string): string {
  return join(notesDir(), `${sessionId}.md`);
}

async function readNotes(sessionId: string): Promise<string[]> {
  try {
    const file = Bun.file(notesFile(sessionId));
    if (!(await file.exists())) {
      return [];
    }
    const text = await file.text();
    return text.split("\n").filter((line) => line.trim().length > 0);
  } catch {
    return [];
  }
}

async function writeNotes(sessionId: string, notes: string[]): Promise<void> {
  try {
    mkdirSync(notesDir(), { recursive: true });
    await Bun.write(notesFile(sessionId), `${notes.join("\n")}\n`);
  } catch {
    // Notes are a convenience — a failed write must not break the session.
  }
}

function stamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export default function notes(pi: ExtensionAPI): void {
  let sessionId = "";
  let notes: string[] = [];
  let panelShown = false;
  let lastCtx: ExtensionContext | undefined;

  function sync(): void {
    NotesLine.setCount(notes.length);
  }

  const PANEL_TAIL = 5;
  let showAll = false;

  // Notes are append-only history, so the interesting ones are the recent
  // ones. The panel shows the tail; /note all expands to the full log.
  function renderPanel(ctx: ExtensionContext): void {
    if (!ctx.hasUI) {
      return;
    }
    if (!panelShown || notes.length === 0) {
      ctx.ui.setWidget("notes-panel", undefined);
      return;
    }
    const theme = ctx.ui.theme;
    const visible = showAll ? notes : notes.slice(-PANEL_TAIL);
    const hidden = notes.length - visible.length;
    const lines = [
      theme.fg(
        "dim",
        "── notes · for yourself, not the agent · click ✎ in the footer to hide ──"
      ),
      ...(hidden > 0
        ? [theme.fg("dim", ` … ${hidden} earlier — /note all`)]
        : []),
      ...visible.map((line) => theme.fg("text", ` ${line}`)),
    ];
    ctx.ui.setWidget("notes-panel", lines);
  }

  async function togglePanel(ctx: ExtensionContext): Promise<void> {
    if (notes.length === 0) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          "No notes yet for this session. Add one with /note add <text>",
          "info"
        );
      }
      return;
    }
    panelShown = !panelShown;
    renderPanel(ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    sessionId = ctx.sessionManager.getSessionId() ?? "scratch";
    notes = await readNotes(sessionId);
    panelShown = notes.length > 0;
    showAll = false;
    sync();
    // Returning to a session with notes is exactly when they matter: the
    // panel opens on its own so the reminders are impossible to miss.
    if (ctx.hasUI) {
      NotesLine.setOnToggle(() => {
        void togglePanel(ctx);
      });
      renderPanel(ctx);
    }
  });

  // Typing anything means the user is back at work — the panel has either
  // been read or consciously ignored.
  pi.on("input", (_event, ctx) => {
    if (panelShown) {
      panelShown = false;
      renderPanel(ctx);
    }
    return { action: "continue" };
  });

  pi.registerCommand("note", {
    description:
      "Scratch notes for yourself — never part of the conversation: /note [add <text>|clear]",
    handler: async (args: string, ctx: ExtensionContext) => {
      lastCtx = ctx;
      const trimmed = args.trim();

      if (trimmed === "") {
        await togglePanel(ctx);
        return;
      }

      if (trimmed === "all") {
        showAll = true;
        panelShown = notes.length > 0;
        renderPanel(ctx);
        return;
      }

      if (trimmed === "clear") {
        notes = [];
        await writeNotes(sessionId, notes);
        panelShown = false;
        sync();
        renderPanel(ctx);
        if (ctx.hasUI) {
          ctx.ui.notify("Notes cleared.", "info");
        }
        return;
      }

      const addMatch = /^add\s+(.+)$/s.exec(trimmed);
      if (addMatch) {
        // Multiline input: each non-empty line becomes its own entry —
        // pasting a block equals several quick adds, which is the point of
        // an append-only history.
        const lines = addMatch[1]!
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        if (lines.length === 0) {
          if (ctx.hasUI) {
            ctx.ui.notify("Usage: /note add <text>", "info");
          }
          return;
        }
        const time = stamp();
        for (const line of lines) {
          notes.push(`- [${time}] ${line}`);
        }
        await writeNotes(sessionId, notes);
        sync();
        renderPanel(ctx);
        return;
      }

      if (ctx.hasUI) {
        ctx.ui.notify(
          "Usage: /note [add <text>|all|clear] — bare /note toggles the panel",
          "info"
        );
      }
    },
  });
}
