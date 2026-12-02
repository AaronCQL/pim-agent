import { describe, expect, test } from "bun:test";
import { assembleEvidence, renderEvidence, stalenessMinutes } from "./evidence";

function userEntry(text: string, timestamp: string) {
  return {
    type: "message",
    timestamp,
    message: {
      role: "user",
      content: [{ type: "text", text }],
    },
  };
}

function assistantEntry(
  text: string,
  timestamp: string,
  toolCalls?: unknown[]
) {
  return {
    type: "message",
    timestamp,
    message: {
      role: "assistant",
      content: [...(toolCalls ?? []), { type: "text", text }],
    },
  };
}

describe("stalenessMinutes", () => {
  test("measures minutes since the last timestamped entry", () => {
    const now = Date.parse("2026-12-01T20:00:00Z");
    const entries = [
      userEntry("hello", "2026-12-01T18:00:00Z"),
      userEntry("more", "2026-12-01T18:30:00Z"),
    ];
    expect(stalenessMinutes(entries, now)).toBe(90);
  });

  test("ignores fresh metadata entries pi appends when opening the session", () => {
    // Regression: pi writes model_change/thinking_level_change entries with
    // current timestamps at session open — staleness measured from the last
    // entry would always be zero.
    const now = Date.parse("2026-12-01T20:00:00Z");
    const entries = [
      userEntry("hello", "2026-12-01T17:00:00Z"),
      { type: "model_change", timestamp: "2026-12-01T20:00:00Z" },
      { type: "thinking_level_change", timestamp: "2026-12-01T20:00:00Z" },
    ];
    expect(stalenessMinutes(entries, now)).toBe(180);
  });

  test("zero for empty or untimed entries", () => {
    expect(stalenessMinutes([], 1000)).toBe(0);
    expect(stalenessMinutes([{ type: "message" }], 1000)).toBe(0);
  });
});

describe("assembleEvidence", () => {
  test("collects user prompts oldest-first capped at five", () => {
    const entries = Array.from({ length: 8 }, (_, i) =>
      userEntry(`prompt ${i + 1}`, "2026-12-01T10:00:00Z")
    );
    const evidence = assembleEvidence(
      entries,
      [],
      Date.parse("2026-12-01T20:00:00Z")
    );
    expect(evidence.userPrompts.length).toBe(5);
    expect(evidence.userPrompts[0]).toBe("prompt 4");
    expect(evidence.userPrompts[4]).toBe("prompt 8");
  });

  test("collects written/edited files without duplicates", () => {
    const entries = [
      assistantEntry("done", "2026-12-01T10:00:00Z", [
        {
          type: "toolCall",
          name: "write",
          arguments: { path: "src/a.ts" },
        },
        {
          type: "toolCall",
          name: "edit",
          arguments: { path: "src/b.ts" },
        },
        {
          type: "toolCall",
          name: "write",
          arguments: { path: "src/a.ts" },
        },
      ]),
    ];
    const evidence = assembleEvidence(entries, [], Date.now());
    expect(evidence.filesTouched).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("keeps the last assistant text and the notes", () => {
    const entries = [
      assistantEntry("first reply", "2026-12-01T10:00:00Z"),
      assistantEntry("final reply", "2026-12-01T11:00:00Z"),
    ];
    const evidence = assembleEvidence(
      entries,
      ["- [19:21] chờ merge"],
      Date.now()
    );
    expect(evidence.lastAssistantText).toContain("final reply");
    expect(evidence.notes).toEqual(["- [19:21] chờ merge"]);
  });

  test("renderEvidence sections only appear when they have content", () => {
    const evidence = assembleEvidence(
      [userEntry("do something", "2026-12-01T10:00:00Z")],
      [],
      Date.now()
    );
    const rendered = renderEvidence(evidence);
    expect(rendered).toContain("recent user messages");
    expect(rendered).toContain("do something");
    expect(rendered).not.toContain("files written or edited");
    expect(rendered).not.toContain("scratch notes");
  });
});
