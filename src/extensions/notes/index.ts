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

// Notes persist the full local timestamp (YYYY-MM-DDTHH:MM) so rendering can
// adapt to when the reader comes back — a note written yesterday means
// something different from one written an hour ago, and only the full stamp
// preserves that distinction.
function stamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

const STAMP_PATTERN = /\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})\]\s*/;
// Adaptive rendering: same-day notes show just the time, yesterday gets a
// "yday" marker, anything older shows the date. Reading notes is almost
// always about "how long ago did I write this", so the answer is baked in.
export function renderStamp(line: string, now: Date = new Date()): string {
  const iso = STAMP_PATTERN.exec(line);
  if (!iso) {
    // Legacy HH:MM stamps have no date information — render as written.
    return line;
  }
  const written = new Date(iso[1]!);
  const time = iso[1]!.slice(11);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  let label: string;
  if (sameDay(written, now)) {
    label = time;
  } else if (sameDay(written, yesterday)) {
    label = `yday ${time}`;
  } else {
    const pad = (n: number) => String(n).padStart(2, "0");
    label = `${pad(written.getDate())}/${pad(written.getMonth() + 1)} ${time}`;
  }
  return line.replace(STAMP_PATTERN, `[${label}] `);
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
      ...visible.map((line) => theme.fg("text", ` ${renderStamp(line)}`)),
    ];
    ctx.ui.setWidget("notes-panel", lines);
  }

  async function togglePanel(ctx: ExtensionContext): Promise<void> {
    if (notes.length === 0) {
      // The footer icon is always visible, so this click is how people
      // discover what notes even are — make the empty state teach.
      if (ctx.hasUI) {
        ctx.ui.notify(
          "Notes are scratch space for yourself — the agent never sees them. Jot one with /note add <text>; click ✎ again once it exists.",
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
