import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CollisionLine } from "../../shared/CollisionLine";
import {
  ACTIVE_FILE_WINDOW_MS,
  MAX_ACTIVE_FILES,
  isFresh,
  readAllPresence,
  removePresence,
  writePresence,
  type Presence,
} from "./presence";

// Collision awareness across concurrent sessions: when two windows work the
// same file, both should know before the overwrite, not after. Warn-never-
// block — the warning is appended to the write/edit tool result so the agent
// can steer around it, and a footer indicator tells the human. Detection
// scope is same-file only; same-repo-different-file is normal parallel work.

const WRITE_TOOLS = new Set(["write", "edit"]);

function normalize(path: string, cwd: string): string {
  if (path.startsWith("/")) {
    return path;
  }
  return `${cwd.replace(/\/$/, "")}/${path}`;
}

export default function collisions(pi: ExtensionAPI): void {
  let sessionId = "";
  let cwd = "";
  let ownFiles: string[] = [];
  let ownFilesUpdated = 0;
  let writing = false;

  async function publishHeartbeat(title: string | null): Promise<void> {
    if (!sessionId || writing) {
      return;
    }
    writing = true;
    try {
      const now = Date.now();
      // The active window slides forward: a file we touched twenty minutes
      // ago is no longer a collision surface worth reporting.
      if (now - ownFilesUpdated > ACTIVE_FILE_WINDOW_MS) {
        ownFiles = [];
      }
      const presence: Presence = {
        sessionId,
        pid: process.pid,
        cwd,
        branch: null,
        title,
        heartbeat: now,
        activeFiles: ownFiles.slice(-MAX_ACTIVE_FILES),
        updatedAt: ownFilesUpdated || now,
      };
      await writePresence(presence);
    } catch {
      // Presence is best-effort — never let IO trouble reach the session.
    } finally {
      writing = false;
    }
  }

  async function refreshCollisions(): Promise<void> {
    const now = Date.now();
    const others = (await readAllPresence()).filter(
      (p) => p.sessionId !== sessionId && isFresh(p, now)
    );
    const overlap = new Set<string>();
    for (const other of others) {
      for (const file of other.activeFiles) {
        if (ownFiles.includes(file)) {
          overlap.add(file);
        }
      }
    }
    CollisionLine.setCollisions([...overlap]);
  }

  pi.on("session_start", async (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId() ?? "";
    cwd = ctx.cwd ?? process.cwd();
    ownFiles = [];
    CollisionLine.setCollisions([]);
    await publishHeartbeat(ctx.sessionManager.getSessionName?.() ?? null);
  });

  pi.on("session_shutdown", async () => {
    if (sessionId) {
      await removePresence(sessionId);
    }
  });

  // Every tool call is a lazy heartbeat — freshness without timers.
  pi.on("tool_call", async (event) => {
    await publishHeartbeat(null);
    if (!WRITE_TOOLS.has(event.toolName)) {
      return undefined;
    }
    const path = (event.input as { path?: string }).path;
    if (typeof path !== "string") {
      return undefined;
    }
    const abs = normalize(path, cwd);
    if (!ownFiles.includes(abs)) {
      ownFiles.push(abs);
    }
    ownFilesUpdated = Date.now();
    await publishHeartbeat(null);

    return undefined;
  });

  // Append the warning to write/edit results so the agent sees it.
  pi.on("tool_result", async (event) => {
    if (!WRITE_TOOLS.has(event.toolName) || event.isError) {
      return undefined;
    }
    const path = (event.input as { path?: string }).path;
    if (typeof path !== "string") {
      return undefined;
    }
    const abs = normalize(path, cwd);
    const others = (await readAllPresence()).filter(
      (p) => p.sessionId !== sessionId && isFresh(p)
    );
    const conflicts = others.filter((p) => p.activeFiles.includes(abs));
    if (conflicts.length === 0) {
      return undefined;
    }
    const names = conflicts
      .map((p) => {
        const age = Math.round((Date.now() - p.updatedAt) / 60_000);
        return `${p.title ?? p.sessionId.slice(0, 8)} (${age}m ago)`;
      })
      .join(", ");
    // Pi's runner copies the event before dispatch — mutation is invisible.
    // Modifications must come back as the handler's return value.
    return {
      content: [
        ...event.content,
        {
          type: "text" as const,
          text: `\n\n⚠ collision warning: another session is also editing this file — ${names}. Consider coordinating with the user before overwriting each other's work.`,
        },
      ],
    };
  });

  // Refresh the footer overlap list whenever the agent finishes a turn.
  pi.on("agent_end", async () => {
    await refreshCollisions();
  });
}
