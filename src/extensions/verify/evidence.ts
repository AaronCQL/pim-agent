// Mechanical evidence extraction for /verify. Everything here is pure
// session-entry reading — no LLM, no guessing. The output is the ground
// truth a verifier cross-checks claims against.

export type ToolRun = {
  readonly tool: string;
  readonly summary: string;
  readonly isError: boolean;
  readonly exitCode: number | null;
};

export type VerifyEvidence = {
  readonly scopeDescription: string;
  readonly finalAssistantText: string;
  readonly toolRuns: readonly ToolRun[];
  readonly filesWritten: readonly string[];
  readonly filesEdited: readonly string[];
  readonly compactionCount: number;
  readonly truncated: boolean;
};

type EntryLike = {
  readonly type: string;
  readonly id?: string;
  readonly message?: {
    readonly role?: string;
    readonly content?: unknown;
    readonly toolName?: string;
    readonly details?: { readonly exitCode?: number } | undefined;
    readonly isError?: boolean;
  };
};

const MAX_FINAL_MESSAGE_CHARS = 6_000;
const MAX_TOOL_RUNS = 60;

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

function firstLine(text: string, max = 120): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function summarizeToolCall(
  toolName: string,
  args: Record<string, unknown>
): string {
  switch (toolName) {
    case "bash":
      return String(args.command ?? "").slice(0, 160);
    case "edit":
    case "write":
    case "read":
      return String(args.path ?? "");
    default:
      return firstLine(JSON.stringify(args).slice(0, 160));
  }
}

// Entries since the last compaction boundary. Compaction only replaces the
// live context — the session file is append-only, so pre-compact truth stays
// recoverable. Returns all entries when --all-style scanning is requested.
export function entriesInScope(
  entries: readonly EntryLike[],
  includePreCompaction: boolean
): readonly EntryLike[] {
  if (includePreCompaction) {
    return entries;
  }
  let lastCompactionIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.type === "compaction") {
      lastCompactionIndex = i;
      break;
    }
  }
  return lastCompactionIndex === -1
    ? entries
    : entries.slice(lastCompactionIndex + 1);
}

// Tool calls and their outcomes are recorded as paired assistant toolCall /
// toolResult messages, linked by toolCallId.
export function extractEvidence(
  entries: readonly EntryLike[],
  includePreCompaction: boolean
): VerifyEvidence {
  const scoped = entriesInScope(entries, includePreCompaction);
  const compactionCount = includePreCompaction
    ? entries.filter((e) => e.type === "compaction").length
    : 0;

  const toolRuns: ToolRun[] = [];
  const pending = new Map<
    string,
    { tool: string; summary: string; path?: string }
  >();
  const filesWritten: string[] = [];
  const filesEdited: string[] = [];
  let truncated = false;
  let finalAssistantText = "";

  for (const entry of scoped) {
    if (entry.type !== "message" || !entry.message) {
      continue;
    }
    const message = entry.message;

    if (message.role === "assistant") {
      const content = message.content;
      if (Array.isArray(content)) {
        for (const part of content as Record<string, unknown>[]) {
          if (
            part?.["type"] === "toolCall" &&
            typeof part["name"] === "string" &&
            typeof part["id"] === "string"
          ) {
            const name = part["name"] as string;
            const args = (part["arguments"] ?? {}) as Record<string, unknown>;
            pending.set(part["id"] as string, {
              tool: name,
              summary: summarizeToolCall(name, args),
              path:
                typeof args["path"] === "string"
                  ? (args["path"] as string)
                  : undefined,
            });
          }
        }
      }
      const text = textOf(message.content).trim();
      if (text) {
        finalAssistantText = text;
      }
      continue;
    }

    if (message.role === "toolResult") {
      const result = message as { toolCallId?: string };
      const call =
        (result.toolCallId ? pending.get(result.toolCallId) : undefined) ??
        undefined;
      if (result.toolCallId) {
        pending.delete(result.toolCallId);
      }
      const toolName = call?.tool ?? message.toolName ?? "unknown";
      const isError = message.isError === true;
      const exitCode = message.details?.exitCode ?? null;
      if (toolRuns.length < MAX_TOOL_RUNS) {
        toolRuns.push({
          tool: toolName,
          summary: call?.summary ?? "",
          isError,
          exitCode,
        });
      } else {
        truncated = true;
      }

      if (!isError && call?.path) {
        if (toolName === "write" && !filesWritten.includes(call.path)) {
          filesWritten.push(call.path);
        }
        if (toolName === "edit" && !filesEdited.includes(call.path)) {
          filesEdited.push(call.path);
        }
      }
      continue;
    }
  }

  // Unmatched tool calls (still running or results lost) still count as runs.
  for (const call of pending.values()) {
    if (toolRuns.length < MAX_TOOL_RUNS) {
      toolRuns.push({
        tool: call.tool,
        summary: call.summary,
        isError: false,
        exitCode: null,
      });
    }
  }

  if (finalAssistantText.length > MAX_FINAL_MESSAGE_CHARS) {
    finalAssistantText = `${finalAssistantText.slice(0, MAX_FINAL_MESSAGE_CHARS)}\n…`;
    truncated = true;
  }

  return {
    scopeDescription: includePreCompaction
      ? compactionCount > 0
        ? `full session (across ${compactionCount} compaction${compactionCount === 1 ? "" : "s"})`
        : "full session"
      : "since the last compaction",
    finalAssistantText,
    toolRuns,
    filesWritten,
    filesEdited,
    compactionCount,
    truncated,
  };
}

export function renderEvidence(evidence: VerifyEvidence): string {
  const lines: string[] = [
    `scope: ${evidence.scopeDescription}`,
    "",
    "## tool executions",
  ];
  if (evidence.toolRuns.length === 0) {
    lines.push("- (none)");
  }
  for (const run of evidence.toolRuns) {
    const status =
      run.exitCode !== null
        ? `exit ${run.exitCode}`
        : run.isError
          ? "error"
          : "ok";
    lines.push(`- [${run.tool}] ${run.summary || "(no summary)"} → ${status}`);
  }
  lines.push(
    "",
    "## files written",
    ...(evidence.filesWritten.length > 0
      ? evidence.filesWritten.map((f) => `- ${f}`)
      : ["- (none)"])
  );
  lines.push(
    "",
    "## files edited",
    ...(evidence.filesEdited.length > 0
      ? evidence.filesEdited.map((f) => `- ${f}`)
      : ["- (none)"])
  );
  lines.push(
    "",
    "## agent's final report",
    evidence.finalAssistantText || "(no assistant text in scope)"
  );
  if (evidence.truncated) {
    lines.push("", "(evidence truncated for size)");
  }
  return lines.join("\n");
}
