import { describe, expect, test } from "bun:test";
import { verdictOf } from "./index";

describe("verdictOf", () => {
  test("clean when no warnings, contradictions, or high risks", () => {
    const report = `✅ Verified
- claims check out — src/foo.ts:12

Review risks
- [low] src/foo.ts — cosmetic only — mitigation: none needed

Overall: everything verified`;
    expect(verdictOf(report)).toBe("clean");
  });

  test("attention when a claim is unverifiable", () => {
    const report = `⚠️ Unverifiable
- no evidence of a test run

Overall: human should look`;
    expect(verdictOf(report)).toBe("attention");
  });

  test("attention when a claim is contradicted", () => {
    const report = `❌ Contradicted
- agent says tests pass but no run exists

Overall: fabrication detected`;
    expect(verdictOf(report)).toBe("attention");
  });

  test("risk when verification passes but high-risk files exist", () => {
    const report = `✅ Verified
- all claims check out

Review risks
- [high] src/db/migrate.ts — no down-path for the migration — mitigation: test on staging first

Overall: verified, review carefully`;
    expect(verdictOf(report)).toBe("risk");
  });

  test("attention beats risk when both present", () => {
    const report = `⚠️ Unverifiable
- something unclear

Review risks
- [high] src/x.ts — risky — mitigation: check`;
    expect(verdictOf(report)).toBe("attention");
  });

  test("medium and low risks alone stay clean", () => {
    const report = `✅ Verified

Review risks
- [medium] src/x.ts — moderate — mitigation: glance at it
- [low] src/y.ts — minor — mitigation: none`;
    expect(verdictOf(report)).toBe("clean");
  });

  test("no significant risks stays clean", () => {
    const report = `✅ Verified

Review risks
No significant review risks.`;
    expect(verdictOf(report)).toBe("clean");
  });
});
