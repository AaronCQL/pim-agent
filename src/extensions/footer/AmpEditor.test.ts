import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AgentState } from "../../shared/AgentState";
import { AmpEditor, fitBorder } from "./AmpEditor";

describe("fitBorder", () => {
  test("places status text inside a full-width editor border", () => {
    const rendered = fitBorder(
      " 9% of 300K ",
      " smart 14-skills ",
      60,
      (s) => s
    );

    expect(rendered).toStartWith("─ 9% of 300K ");
    expect(rendered).toEndWith(" smart 14-skills ─");
    expect(visibleWidth(rendered)).toBe(60);
  });

  test("truncates labels before exceeding narrow widths", () => {
    for (const width of [0, 1, 5, 10, 20]) {
      const rendered = fitBorder(
        " long context label ",
        " long model label ",
        width,
        (s) => s
      );
      expect(visibleWidth(rendered)).toBeLessThanOrEqual(width);
    }
  });

  test("centers the scroll marker between the labels", () => {
    const rendered = fitBorder(
      " 9% of 300K ",
      " model ",
      60,
      (s) => s,
      " ↑ 4 "
    );

    expect(rendered).toContain(" ↑ 4 ");
    expect(visibleWidth(rendered)).toBe(60);
  });

  test("drops the scroll marker instead of squeezing the labels", () => {
    const rendered = fitBorder(" context ", " model ", 22, (s) => s, " ↑ 4 ");

    expect(rendered).not.toContain("↑");
    expect(rendered).toStartWith("─ context ");
    expect(visibleWidth(rendered)).toBe(22);
  });

  test("truncates long ANSI and wide-character labels in one pass", () => {
    const rendered = fitBorder(
      " context ",
      ` \x1b[32m${"模型".repeat(100)}\x1b[39m `,
      40,
      (s) => s
    );

    expect(rendered).toStartWith("─ context ");
    expect(visibleWidth(rendered)).toBe(40);
  });
});

type BorderRenderer = {
  renderTopBorder(width: number, hiddenLineCount: number): string;
  renderBottomBorder(width: number, hiddenLineCount: number): string;
  setWorkingStatusIndicator(indicator: unknown): void;
};

function makeEditor(
  cost = 0,
  git = { branch: "", dirty: false, ahead: 0, behind: 0 },
  sessionName = ""
): BorderRenderer {
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
  };
  const editor = new AmpEditor(
    {} as never,
    { borderColor: (text: string) => text } as never,
    {} as never,
    {
      pi: { getThinkingLevel: () => "smart" },
      ctx: {
        ui: { theme },
        model: { provider: "hdwebsoft-proxy", id: "gemini-3.8-flash" },
        sessionManager: {
          getCwd: () => "/tmp/repo",
          getSessionName: () => sessionName,
        },
        getContextUsage: () => ({ percent: 9, contextWindow: 300000 }),
      },
      getGitState: () => git,
      getStats: () => ({ cost, contextText: "9% of 300K" }),
      initialHistory: [],
    } as never
  );
  return editor as unknown as BorderRenderer;
}

const workingStatus = {
  renderInBorder: (width: number) => "⣾ Working…".slice(0, width),
  renderSpinnerInBorder: () => "⣾",
};

describe("AmpEditor borders", () => {
  test("shows context and model chips while idle", () => {
    const rendered = makeEditor().renderTopBorder(60, 0);

    expect(rendered).toStartWith("─ 9% of 300K ");
    expect(rendered).toEndWith(" smart hdwebsoft-proxy/gemini-3.8-flash ─");
    expect(visibleWidth(rendered)).toBe(60);
  });

  test("replaces the context chip with the embedded working status", () => {
    const editor = makeEditor();
    editor.setWorkingStatusIndicator(workingStatus);
    const rendered = editor.renderTopBorder(60, 0);

    expect(rendered).toStartWith("─ ⣾ Working… ");
    expect(rendered).not.toContain("9% of 300K");
    expect(rendered).toEndWith(" smart hdwebsoft-proxy/gemini-3.8-flash ─");
  });

  test("falls back to the bare spinner when the label would crowd the model", () => {
    const editor = makeEditor();
    editor.setWorkingStatusIndicator(workingStatus);
    const rendered = editor.renderTopBorder(38, 0);

    expect(rendered).toStartWith("─ ⣾ ");
    expect(rendered).not.toContain("Working");
    expect(visibleWidth(rendered)).toBe(38);
  });

  test("restores the context chip once the status is cleared", () => {
    const editor = makeEditor();
    editor.setWorkingStatusIndicator(workingStatus);
    editor.setWorkingStatusIndicator(undefined);

    expect(editor.renderTopBorder(60, 0)).toStartWith("─ 9% of 300K ");
  });

  test("keeps the editor's scroll markers", () => {
    const editor = makeEditor(1.5);

    expect(editor.renderTopBorder(60, 4)).toContain("↑ 4 ");
    expect(editor.renderBottomBorder(60, 2)).toContain("↓ 2 ");
  });

  test("long activity captions never push path and git off the border", async () => {
    // Regression: the caption used to truncate against a fixed width-40
    // guess, so a long activity message consumed the line and starved the
    // reference data. Reference facts outrank ambient context — path and
    // git must survive even the chattiest caption.
    const { ActivityLine } = await import("../../shared/ActivityLine");
    ActivityLine.setText(
      "a very long activity message describing in great detail what the agent is currently doing with many words"
    );
    try {
      const rendered = makeEditor(1.5, {
        branch: "main",
        dirty: true,
        ahead: 2,
        behind: 1,
      }).renderBottomBorder(80, 0);
      expect(rendered).toContain("repo");
      expect(rendered).toContain("↑2");
      expect(visibleWidth(rendered)).toBe(80);
    } finally {
      ActivityLine.setText(undefined);
    }
  });

  test("session label appears in the caption span and outlives the caption", async () => {
    const { ActivityLine } = await import("../../shared/ActivityLine");
    ActivityLine.setText("doing some work in this window right now");
    try {
      const wide = makeEditor(1.5, undefined, "fix-auth").renderBottomBorder(
        100,
        0
      );
      expect(wide).toContain("fix-auth");
      expect(wide).toContain("·");
      // Narrow: caption tail truncates first, identity survives
      const narrow = makeEditor(1.5, undefined, "fix-auth").renderBottomBorder(
        50,
        0
      );
      expect(narrow).toContain("fix-auth");
    } finally {
      ActivityLine.setText(undefined);
    }
  });

  test("shows cost and cwd on the bottom border", () => {
    const rendered = makeEditor(1.5).renderBottomBorder(60, 0);

    expect(rendered).toStartWith("─ $1.50");
    expect(rendered).toEndWith(" repo ─");
    expect(visibleWidth(rendered)).toBe(60);
  });

  test("the notes icon is visible even with zero notes", async () => {
    // Discoverability contract: a feature hidden until first use is never
    // found. The bare pencil glyph must render before the first note exists;
    // clicking it then surfaces usage guidance.
    const { NotesLine } = await import("../../shared/NotesLine");
    NotesLine.resetForTests();
    try {
      const rendered = makeEditor(1.5).renderBottomBorder(60, 0);
      expect(rendered).toContain("✎");
      expect(rendered).not.toContain("✎0");
    } finally {
      NotesLine.resetForTests();
    }
  });
});

describe("agent state in the bottom border", () => {
  test("a compaction state outranks the caption and uses the warning tone", () => {
    AgentState.resetForTests();
    AgentState.set("compact", "compacting…");
    try {
      const rendered = makeEditor(1.5).renderBottomBorder(80, 0);
      expect(rendered).toContain("compacting…");
    } finally {
      AgentState.resetForTests();
    }
  });

  test("clearing the state restores the caption", () => {
    AgentState.resetForTests();
    AgentState.set("verify", "verifying…");
    AgentState.clear("verify");
    const rendered = makeEditor(1.5).renderBottomBorder(80, 0);
    expect(rendered).not.toContain("verifying…");
  });

  test("a stale writer cannot clear a newer state", () => {
    AgentState.resetForTests();
    AgentState.set("compact", "compacting…");
    AgentState.clear("verify");
    const state = AgentState.get();
    expect(state.tone).toBe("compact");
    AgentState.resetForTests();
  });
});

describe("contextToken", () => {
  function ctxWithPercent(percent: number | null) {
    return {
      getContextUsage: () =>
        percent === null ? null : { percent, contextWindow: 272000 },
      model: { contextWindow: 272000 },
    } as never;
  }

  test("is muted when there is plenty of room", async () => {
    const { contextToken } = await import("./AmpEditor");
    expect(contextToken(ctxWithPercent(5))).toBe("muted");
    expect(contextToken(ctxWithPercent(59))).toBe("muted");
  });

  test("turns amber once the window is mostly full", async () => {
    const { contextToken } = await import("./AmpEditor");
    expect(contextToken(ctxWithPercent(60))).toBe("warning");
    expect(contextToken(ctxWithPercent(79))).toBe("warning");
  });

  test("turns red when compaction is imminent", async () => {
    const { contextToken } = await import("./AmpEditor");
    expect(contextToken(ctxWithPercent(80))).toBe("error");
    expect(contextToken(ctxWithPercent(97))).toBe("error");
  });

  test("stays muted when usage is unavailable", async () => {
    const { contextToken } = await import("./AmpEditor");
    expect(contextToken(ctxWithPercent(null))).toBe("muted");
  });
});

describe("compact path and branch display", () => {
  test("shows the basename instead of the full path by default", () => {
    const rendered = makeEditor(1.5).renderBottomBorder(80, 0);
    expect(rendered).toContain(" repo ");
    expect(rendered).not.toContain("/tmp/repo");
  });

  test("shows the git icon without the branch name by default", () => {
    const editor = makeEditor(1.5, {
      branch: "feat/long-branch-name",
      dirty: true,
      ahead: 2,
      behind: 0,
    });
    const rendered = editor.renderBottomBorder(100, 0);
    expect(rendered).toContain("[!↑2]");
    expect(rendered).not.toContain("feat/long-branch-name");
  });

  test("clicking the git segment expands the branch name", () => {
    const editor = makeEditor(1.5, {
      branch: "feat/long-branch-name",
      dirty: true,
      ahead: 0,
      behind: 0,
    });
    // Simulate the toggle the click handler performs.
    (editor as unknown as { expandBranch: boolean }).expandBranch = true;
    const rendered = editor.renderBottomBorder(120, 0);
    expect(rendered).toContain("feat/long-branch-name");
  });

  test("expanding the path shows the full directory", () => {
    const editor = makeEditor(1.5);
    (editor as unknown as { expandPath: boolean }).expandPath = true;
    const rendered = editor.renderBottomBorder(100, 0);
    expect(rendered).toContain("/tmp/repo");
  });
});

describe("click range alignment in the bottom border", () => {
  test("notes/verify/path ranges match where the glyphs actually render", async () => {
    const { NotesLine } = await import("../../shared/NotesLine");
    const { VerifyLine } = await import("../../shared/VerifyLine");
    const { CollisionLine } = await import("../../shared/CollisionLine");
    const { JournalLine } = await import("../../shared/JournalLine");
    NotesLine.resetForTests();
    CollisionLine.resetForTests();
    try {
      // Populate every segment: collision, notes, verify, journal.
      NotesLine.setCount(3);
      CollisionLine.setCollisions(["/repo/a.ts", "/repo/b.ts"]);
      JournalLine.setText("mem");
      const editor = makeEditor(1.5, {
        branch: "main",
        dirty: false,
        ahead: 0,
        behind: 0,
      }) as unknown as {
        renderBottomBorder(width: number, hidden: number): string;
        notesStart: number;
        notesEnd: number;
        verifyStart: number;
        verifyEnd: number;
        pathStart: number;
        pathEnd: number;
      };
      const width = 100;
      const rendered = editor.renderBottomBorder(width, 0);
      // The pencil glyph's position in the rendered row must fall inside
      // the computed notes click range.
      const pencilIndex = rendered.indexOf("✎");
      expect(pencilIndex).toBeGreaterThanOrEqual(0);
      expect(pencilIndex).toBeGreaterThanOrEqual(editor.notesStart);
      expect(pencilIndex).toBeLessThanOrEqual(editor.notesEnd + 1);
      // The collision bolt renders before the pencil.
      const boltIndex = rendered.indexOf("⚡");
      expect(boltIndex).toBeGreaterThanOrEqual(0);
      expect(boltIndex).toBeLessThan(pencilIndex);
    } finally {
      NotesLine.resetForTests();
      CollisionLine.resetForTests();
      JournalLine.setText(undefined);
    }
  });

  test("click ranges are disabled when the border is too narrow", async () => {
    const editor = makeEditor(1.5, {
      branch: "main",
      dirty: true,
      ahead: 2,
      behind: 1,
    }) as unknown as {
      renderBottomBorder(width: number, hidden: number): string;
      notesStart: number;
      pathStart: number;
    };
    // At width 24 the right segment no longer fits — ranges go dead.
    editor.renderBottomBorder(24, 0);
    expect(editor.notesStart).toBe(-1);
    expect(editor.pathStart).toBe(-1);
  });
});
