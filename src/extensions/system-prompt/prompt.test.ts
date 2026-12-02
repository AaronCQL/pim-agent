import { describe, expect, test } from "bun:test";
import { buildSystemPrompt, describeOs } from "./prompt";

describe("buildSystemPrompt", () => {
  test("emits a best-effort os field instead of process.platform", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
      os: "Ubuntu 24.04.2 LTS",
    });

    expect(prompt).toContain("- os: Ubuntu 24.04.2 LTS");
    expect(prompt).not.toContain("- platform:");
  });

  test("includes the diagrams behavioral block between system_instructions and environment", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("<diagrams>");
    expect(prompt).toContain("mermaid");
    expect(prompt).toContain("</diagrams>");

    const sysIdx = prompt.indexOf("</system_instructions>");
    const diaIdx = prompt.indexOf("<diagrams>");
    const envIdx = prompt.indexOf("<environment>");
    expect(sysIdx).toBeLessThan(diaIdx);
    expect(diaIdx).toBeLessThan(envIdx);
  });

  test("includes all behavioral blocks in a fixed order", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    const order = [
      "</system_instructions>",
      "<autonomy_and_persistence>",
      "<investigate_before_acting>",
      "<pragmatism_and_scope>",
      "<risk_awareness>",
      "<confidence_and_clarification>",
      "<calibrated_voice>",
      "<verification>",
      "<executing_actions_with_care>",
      "<tool_use>",
      "<subagent_delegation>",
      "<output_efficiency>",
      "<diagrams>",
      "<environment>",
    ];

    let previous = -1;
    for (const marker of order) {
      const idx = prompt.indexOf(marker);
      expect(idx).toBeGreaterThan(previous);
      previous = idx;
    }
  });

  test("calibrated voice teaches registers, anti-hedging, attention routing", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("Speak in the register the evidence earns");
    expect(prompt).toContain("Never use numeric confidence scores");
    expect(prompt).toContain("blanket disclaimers");
    expect(prompt).toContain("attention routing only works when it is rare");
  });

  test("verification claims must carry their proof", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("Claims carry their proof");
    expect(prompt).toContain("bun test: 1253 pass 0 fail");
  });

  test("confidence block teaches the reversibility-ambiguity ask test", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("hard to reverse AND genuinely ambiguous");
    expect(prompt).toContain("assuming X; correct me if not");
    expect(prompt).toContain("babysitting");
  });

  test("verification teaches diff-review-before-done for non-trivial work", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("read your own diff once as a reviewer");
    expect(prompt).toContain("half-applied refactors");
    expect(prompt).toContain("trivial one-file changes");
  });

  test("evidence grounding is scoped to behavior that matters", () => {
    // The bound is the feature: unbounded evidence requirements would
    // multiply reads and contradict the offloading guidance.
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("behavior that matters");
    expect(prompt).toContain("at least one real in-repo usage");
    expect(prompt).toContain("do not need citation hunts");
  });

  test("output efficiency teaches format rules and edit discipline", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("file_path:line");
    expect(prompt).toContain("smallest edit");
    expect(prompt).toContain("blind trust");
  });

  test("subagent guidance distinguishes reading-to-find from reading-to-understand", () => {
    // The cost-leverage rule: bulk exploration delegates because context is
    // re-paid every turn, while editing/understanding reads stay direct —
    // offloading those trades hallucination for savings, never worth it.
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("reading to find");
    expect(prompt).toContain("reading to understand or edit");
    expect(prompt).toContain("hallucination-prone");
  });

  test("bakes URL, emoji, and tool-call tone rules into system_instructions", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
    });

    expect(prompt).toContain("NEVER generate or guess URLs");
    expect(prompt).toContain("Do not use emojis");
    expect(prompt).toContain("`file_path:line_number`");
    expect(prompt).toContain("Do not use a colon before tool calls");
  });

  test("still emits behavioral blocks when a customPrompt overrides system_instructions", () => {
    const prompt = buildSystemPrompt({
      cwd: "/repo",
      contextFiles: [],
      skillsBlock: "",
      toolGuidelines: [],
      customPrompt: "custom identity here",
    });

    expect(prompt).toContain("custom identity here");
    expect(prompt).not.toContain("<system_instructions>");
    expect(prompt).toContain("<autonomy_and_persistence>");
    expect(prompt).toContain("<verification>");
    expect(prompt).toContain("<tool_use>");
    expect(prompt).toContain("<diagrams>");
  });
});

describe("describeOs", () => {
  test("uses PRETTY_NAME from /etc/os-release on Linux", () => {
    const os = describeOs({
      platform: "linux",
      runCommand: (cmd) =>
        cmd.join(" ") === "cat /etc/os-release"
          ? 'NAME="Ubuntu"\nVERSION="24.04.2 LTS"\nPRETTY_NAME="Ubuntu 24.04.2 LTS"\n'
          : undefined,
    });

    expect(os).toBe("Ubuntu 24.04.2 LTS");
  });

  test("formats macOS from sw_vers", () => {
    const os = describeOs({
      platform: "darwin",
      runCommand: (cmd) =>
        cmd.join(" ") === "sw_vers"
          ? "ProductName:\t\tmacOS\nProductVersion:\t15.5\nBuildVersion:\t\t24F74\n"
          : undefined,
    });

    expect(os).toBe("macOS 15.5");
  });

  test("falls back to process platform when no probe succeeds", () => {
    const os = describeOs({
      platform: "linux",
      runCommand: () => undefined,
    });

    expect(os).toBe("linux");
  });

  test("falls back to NAME and VERSION when PRETTY_NAME is absent", () => {
    const os = describeOs({
      platform: "linux",
      runCommand: (cmd) =>
        cmd.join(" ") === "cat /etc/os-release"
          ? 'NAME=Fedora\nVERSION="40 (Workstation Edition)"'
          : undefined,
    });

    expect(os).toBe("Fedora 40 (Workstation Edition)");
  });
});
