import { describe, expect, test } from "bun:test";
import { entriesInScope, extractEvidence, renderEvidence } from "./evidence";

function assistantText(text: string): unknown {
  return {
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>
): unknown {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: args }],
    },
  };
}

function toolResult(
  toolCallId: string,
  toolName: string,
  options: { isError?: boolean; exitCode?: number } = {}
): unknown {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId,
      toolName,
      isError: options.isError ?? false,
      details:
        options.exitCode !== undefined
          ? { exitCode: options.exitCode }
          : undefined,
      content: [],
    },
  };
}

describe("entriesInScope", () => {
  test("limits scope to entries after the last compaction", () => {
    const entries = [
      { type: "message" },
      { type: "compaction" },
      { type: "message" },
      { type: "message" },
    ] as never[];
    expect(entriesInScope(entries, false)).toHaveLength(2);
    expect(entriesInScope(entries, true)).toHaveLength(4);
  });

  test("returns everything when there is no compaction", () => {
    const entries = [{ type: "message" }, { type: "message" }] as never[];
    expect(entriesInScope(entries, false)).toHaveLength(2);
  });
});

describe("extractEvidence", () => {
  test("captures tool runs with exit codes and error state", () => {
    const entries = [
      toolCall("t1", "bash", { command: "bun test" }),
      toolResult("t1", "bash", { exitCode: 0 }),
      toolCall("t2", "bash", { command: "bun run typecheck" }),
      toolResult("t2", "bash", { exitCode: 1 }),
      toolCall("t3", "bash", { command: "false" }),
      toolResult("t3", "bash", { isError: true }),
    ] as never[];

    const evidence = extractEvidence(entries, false);
    expect(evidence.toolRuns).toHaveLength(3);
    expect(evidence.toolRuns[0]).toMatchObject({
      tool: "bash",
      exitCode: 0,
      isError: false,
    });
    expect(evidence.toolRuns[0]!.summary).toContain("bun test");
    expect(evidence.toolRuns[1]!.exitCode).toBe(1);
    expect(evidence.toolRuns[2]!.isError).toBe(true);
  });

  test("tracks written and edited files only on success", () => {
    const entries = [
      toolCall("w1", "write", { path: "/tmp/a.ts" }),
      toolResult("w1", "write"),
      toolCall("w2", "write", { path: "/tmp/b.ts" }),
      toolResult("w2", "write", { isError: true }),
      toolCall("e1", "edit", { path: "/tmp/c.ts" }),
      toolResult("e1", "edit"),
    ] as never[];

    const evidence = extractEvidence(entries, false);
    expect(evidence.filesWritten).toEqual(["/tmp/a.ts"]);
    expect(evidence.filesEdited).toEqual(["/tmp/c.ts"]);
  });

  test("keeps the last non-empty assistant text as the final report", () => {
    const entries = [
      assistantText("first claim"),
      assistantText("final claim: tests pass"),
    ] as never[];

    const evidence = extractEvidence(entries, false);
    expect(evidence.finalAssistantText).toBe("final claim: tests pass");
  });

  test("scope description reflects compaction boundary", () => {
    const entries = [
      assistantText("pre-compact work"),
      { type: "compaction" },
      assistantText("post-compact report"),
    ] as never[];

    expect(extractEvidence(entries, false).scopeDescription).toBe(
      "since the last compaction"
    );
    expect(extractEvidence(entries, true).scopeDescription).toContain(
      "full session"
    );
  });

  test("post-compaction scope drops pre-compaction tool runs", () => {
    const entries = [
      toolCall("t1", "bash", { command: "bun test" }),
      toolResult("t1", "bash", { exitCode: 0 }),
      { type: "compaction" },
      assistantText("continuing after compact"),
    ] as never[];

    const evidence = extractEvidence(entries, false);
    expect(evidence.toolRuns).toHaveLength(0);
    expect(extractEvidence(entries, true).toolRuns).toHaveLength(1);
  });

  test("unmatched tool calls still surface as runs", () => {
    const entries = [
      toolCall("t9", "bash", { command: "sleep 100" }),
    ] as never[];
    const evidence = extractEvidence(entries, false);
    expect(evidence.toolRuns).toHaveLength(1);
    expect(evidence.toolRuns[0]!.exitCode).toBeNull();
  });
});

describe("renderEvidence", () => {
  test("renders all sections", () => {
    const entries = [
      toolCall("t1", "bash", { command: "bun test" }),
      toolResult("t1", "bash", { exitCode: 0 }),
      assistantText("done"),
    ] as never[];
    const text = renderEvidence(extractEvidence(entries, false));
    expect(text).toContain("## tool executions");
    expect(text).toContain("bun test");
    expect(text).toContain("exit 0");
    expect(text).toContain("## files written");
    expect(text).toContain("## agent's final report");
    expect(text).toContain("done");
  });
});
