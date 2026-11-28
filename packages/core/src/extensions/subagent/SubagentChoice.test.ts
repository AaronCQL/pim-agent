import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";

import { SubagentChoice } from "./SubagentChoice";

const codex = { provider: "openai-codex", id: "codex" } as Model<Api>;
const opus = { provider: "anthropic", id: "opus" } as Model<Api>;
const main = { model: codex, thinkingLevel: "medium" } as const;

describe("SubagentChoice", () => {
  test("a backup is set, kept by other patches, and cleared by null", () => {
    const set = SubagentChoice.patched({}, { backup: "anthropic/opus" });
    const kept = SubagentChoice.patched(set, { thinking: "high" });

    expect(kept).toEqual({ thinking: "high", backup: "anthropic/opus" });
    expect(SubagentChoice.patched(kept, { backup: null })).toEqual({
      thinking: "high",
    });
  });

  test("reads the backup back from the last entry", () => {
    const entries = [
      {
        type: "custom",
        customType: "pim-subagent-choice",
        data: { backup: "anthropic/opus" },
      },
    ];

    expect(SubagentChoice.read(entries)).toEqual({ backup: "anthropic/opus" });
  });

  test("resolves an available backup, and none when it is missing or the model itself", () => {
    const resolve = (backup: string) =>
      SubagentChoice.resolve({ backup }, main, () => [codex, opus]).backup;

    expect(resolve("anthropic/opus")).toBe(opus);
    expect(resolve("anthropic/gone")).toBeUndefined();
    expect(resolve("openai-codex/codex")).toBeUndefined();
  });
});
