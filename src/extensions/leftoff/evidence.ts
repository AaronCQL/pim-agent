// Mechanical evidence assembly for the resume continuity panel. Everything
// here is pure session-entry reading — no LLM, no interpretation. The output
// is raw material a cheap model distills into three-to-five lines.

export type LeftoffEvidence = {
  readonly staleMinutes: number;
  readonly userPrompts: readonly string[];
  readonly filesTouched: readonly string[];
  readonly notes: readonly string[];
  readonly lastAssistantText: string;
};

type EntryLike = {
  readonly type: string;
  readonly timestamp?: string;
  readonly message?: {
    readonly role?: string;
    readonly content?: unknown;
    readonly toolName?: string;
  };
};

const MAX_PROMPTS = 5;
const MAX_PROMPT_CHARS = 200;
const MAX_FILES = 8;
const MAX_ASSISTANT_CHARS = 800;

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter(
        (part): part is { type: string; text?: string } =>
          typeof part === "object" && part !== null && "type" in part
      )
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text!)
      .join("\n");
  }
  return "";
}

// Pi appends metadata entries (model_change, thinking_level_change, custom)
// with fresh timestamps every time it opens a session — the file's last
// entry is always "now". Real activity lives in message entries, so
// staleness must be measured from the last message, not the last entry.
function lastTimestamp(entries: readonly EntryLike[]): number | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.type !== "message") {
      continue;
    }
    const ts = entry.timestamp;
    if (ts) {
      const time = Date.parse(ts);
      if (!Number.isNaN(time)) {
        return time;
      }
    }
  }
  return null;
}

// The staleness gate lives here, mechanical: a resume only matters when the
// user has been away long enough to have genuinely lost the thread.
export function stalenessMinutes(
  entries: readonly EntryLike[],
  now: number = Date.now()
): number {
  const last = lastTimestamp(entries);
  if (last === null) {
    return 0;
  }
  return Math.max(0, Math.round((now - last) / 60_000));
}

export function assembleEvidence(
  entries: readonly EntryLike[],
  notes: readonly string[],
  now: number = Date.now()
): LeftoffEvidence {
  const userPrompts: string[] = [];
  const filesTouched: string[] = [];
  const seenFiles = new Set<string>();
  let lastAssistantText = "";

  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message) {
      continue;
    }
    const message = entry.message;
    const text = textOf(message.content);

    if (message.role === "user" && text.trim().length > 0) {
      const clipped =
        text.length > MAX_PROMPT_CHARS
          ? `${text.slice(0, MAX_PROMPT_CHARS)}…`
          : text;
      userPrompts.push(clipped.replace(/\n+/g, " "));
    }

    if (message.role === "assistant") {
      if (text.trim().length > 0) {
        lastAssistantText = text.slice(-MAX_ASSISTANT_CHARS);
      }
      if (Array.isArray(message.content)) {
        for (const part of message.content as Record<string, unknown>[]) {
          if (
            part?.["type"] === "toolCall" &&
            (part["name"] === "write" || part["name"] === "edit")
          ) {
            const args = (part["arguments"] ?? {}) as Record<string, unknown>;
            const path = args["path"];
            if (typeof path === "string" && !seenFiles.has(path)) {
              seenFiles.add(path);
              filesTouched.push(path);
            }
          }
        }
      }
    }
  }

  return {
    staleMinutes: stalenessMinutes(entries, now),
    userPrompts: userPrompts.slice(-MAX_PROMPTS),
    filesTouched: filesTouched.slice(-MAX_FILES),
    notes,
    lastAssistantText,
  };
}

export function renderEvidence(evidence: LeftoffEvidence): string {
  const lines: string[] = [];
  lines.push("## recent user messages (what the user asked for, oldest first)");
  for (const prompt of evidence.userPrompts) {
    lines.push(`- ${prompt}`);
  }
  if (evidence.filesTouched.length > 0) {
    lines.push("", "## files written or edited");
    for (const file of evidence.filesTouched) {
      lines.push(`- ${file}`);
    }
  }
  if (evidence.notes.length > 0) {
    lines.push("", "## user's own scratch notes");
    for (const note of evidence.notes) {
      lines.push(`- ${note}`);
    }
  }
  if (evidence.lastAssistantText) {
    lines.push("", "## the agent's last message before the user left");
    lines.push(evidence.lastAssistantText);
  }
  return lines.join("\n");
}
