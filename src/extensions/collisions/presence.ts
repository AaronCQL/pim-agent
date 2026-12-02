// Presence files: how sessions learn about each other without a broker.
// Each session owns ~/.pi/presence/<session-id>.json, updated lazily on tool
// activity (no timers — a session that isn't calling tools isn't editing
// anything). Staleness is the garbage collector: a crashed session's file
// simply stops being fresh, no cleanup process needed.

import { join } from "node:path";

export type Presence = {
  readonly sessionId: string;
  readonly pid: number;
  readonly cwd: string;
  readonly branch: string | null;
  readonly title: string | null;
  readonly heartbeat: number;
  /** Files this session has written/edited recently — the collision surface. */
  readonly activeFiles: readonly string[];
  readonly updatedAt: number;
};

export const HEARTBEAT_FRESH_MS = 2 * 60 * 1000;
export const ACTIVE_FILE_WINDOW_MS = 15 * 60 * 1000;
export const MAX_ACTIVE_FILES = 10;

export function presenceDir(): string {
  return join(process.env.HOME ?? "~", ".pi", "presence");
}

export function presencePath(sessionId: string): string {
  return join(presenceDir(), `${sessionId}.json`);
}

export function isFresh(presence: Presence, now: number = Date.now()): boolean {
  return now - presence.heartbeat < HEARTBEAT_FRESH_MS;
}

/** Read every presence file in the directory, skipping malformed ones. */
export async function readAllPresence(): Promise<Presence[]> {
  const dir = presenceDir();
  let names: string[] = [];
  try {
    const { readdirSync } = await import("node:fs");
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const out: Presence[] = [];
  for (const name of names) {
    try {
      const parsed = JSON.parse(
        await Bun.file(join(dir, name)).text()
      ) as Presence;
      if (
        typeof parsed.sessionId === "string" &&
        typeof parsed.heartbeat === "number" &&
        Array.isArray(parsed.activeFiles)
      ) {
        out.push(parsed);
      }
    } catch {
      // A torn write or schema mismatch must never break the reader.
    }
  }
  return out;
}

/** Atomic-ish write: tmp file then rename, so readers never see a torn file. */
export async function writePresence(presence: Presence): Promise<void> {
  const dir = presenceDir();
  const { mkdirSync, renameSync, writeFileSync } = await import("node:fs");
  mkdirSync(dir, { recursive: true });
  const target = presencePath(presence.sessionId);
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(presence));
  renameSync(tmp, target);
}

/** Best-effort removal at session end; staleness covers the crashes. */
export async function removePresence(sessionId: string): Promise<void> {
  try {
    const { unlinkSync } = await import("node:fs");
    unlinkSync(presencePath(sessionId));
  } catch {
    // Already gone — fine.
  }
}
