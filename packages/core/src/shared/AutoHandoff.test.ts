import { describe, expect, test } from "bun:test";
import { AutoHandoff } from "./AutoHandoff";
import { usePimHome } from "./fixtures/home";
import { PimSettings } from "./PimSettings";

usePimHome("pim-auto-handoff-");

const model = { provider: "one", id: "org/chat" };
const key = "one/org/chat";

describe("AutoHandoff", () => {
  test("overrides follow the provider and full model id, including explicit off", async () => {
    await PimSettings.set("autoHandoff", {});
    expect(await AutoHandoff.percent(model)).toBe(70);
    await Promise.all([
      AutoHandoff.set(null, 99),
      AutoHandoff.set(key, false),
      AutoHandoff.set("two/org/chat", 1),
    ]);
    expect(await AutoHandoff.percent(model)).toBe(false);
    expect(await AutoHandoff.percent({ ...model, provider: "two" })).toBe(1);
    expect(await AutoHandoff.percent(undefined)).toBe(99);
    await AutoHandoff.set(key, null);
    expect(await AutoHandoff.percent(model)).toBe(99);
    await AutoHandoff.set(null, false);
    expect(await AutoHandoff.percent(model)).toBe(false);
    await AutoHandoff.set(null, null);
    expect(await AutoHandoff.percent(model)).toBe(70);
    expect(await PimSettings.get("autoHandoff")).toEqual({
      models: { "two/org/chat": 1 },
    });
  });

  test("reads live and merges with settings written outside this process", async () => {
    await AutoHandoff.set(null, 80);
    await Bun.write(
      PimSettings.path(),
      JSON.stringify({
        autoHandoff: { default: false },
        exa: { apiKey: "other" },
      })
    );
    expect(await AutoHandoff.percent(model)).toBe(false);
    await AutoHandoff.set(key, 50);
    expect(await AutoHandoff.settings()).toEqual({
      default: false,
      models: { [key]: 50 },
    });
    expect(await PimSettings.get("exa")).toEqual({ apiKey: "other" });
  });

  test("invalid writes leave settings intact", async () => {
    await AutoHandoff.set(null, 60);
    for (const value of [0, 100, 1.5, NaN]) {
      await expect(AutoHandoff.set(null, value)).rejects.toThrow();
      await expect(AutoHandoff.set(key, value)).rejects.toThrow();
    }
    await expect(AutoHandoff.set("chat", 50)).rejects.toThrow();
    expect(await AutoHandoff.percent(undefined)).toBe(60);
  });
});
