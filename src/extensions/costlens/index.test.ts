import { describe, expect, test } from "bun:test";
import { analyzeCosts } from "./index";

function assistantTurn(
  cost: number,
  tools: string[],
  usage: { input?: number; cacheRead?: number; output?: number } = {}
) {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: tools.map((name) => ({ type: "toolCall", name, arguments: {} })),
      usage: {
        cost: { total: cost },
        input: usage.input ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        output: usage.output ?? 0,
      },
    },
  };
}

describe("analyzeCosts", () => {
  test("zero turns yield a zero report", () => {
    const report = analyzeCosts([]);
    expect(report.totalCost).toBe(0);
    expect(report.turnCount).toBe(0);
  });

  test("classifies exploration/editing/execution by tool", () => {
    const report = analyzeCosts([
      assistantTurn(0.1, ["read"]),
      assistantTurn(0.2, ["edit"]),
      assistantTurn(0.4, ["bash"]),
    ]);
    expect(report.byClass.exploration).toBeCloseTo(0.1);
    expect(report.byClass.editing).toBeCloseTo(0.2);
    expect(report.byClass.execution).toBeCloseTo(0.4);
    expect(report.totalCost).toBeCloseTo(0.7);
  });

  test("splits mixed-tool turns evenly across their tools", () => {
    const report = analyzeCosts([assistantTurn(0.3, ["read", "edit"])]);
    expect(report.byClass.exploration).toBeCloseTo(0.15);
    expect(report.byClass.editing).toBeCloseTo(0.15);
  });

  test("pure text turns count as other", () => {
    const report = analyzeCosts([assistantTurn(0.1, [])]);
    expect(report.byClass.other).toBeCloseTo(0.1);
  });

  test("unknown tools fall into other without losing cost", () => {
    const report = analyzeCosts([assistantTurn(0.2, ["subagent"])]);
    expect(report.byClass.other).toBeCloseTo(0.2);
    expect(report.totalCost).toBeCloseTo(0.2);
  });

  test("entries without usage do not crash and do not count", () => {
    const report = analyzeCosts([
      { type: "message", message: { role: "assistant", content: [] } },
      assistantTurn(0.1, ["read"]),
    ]);
    expect(report.turnCount).toBe(1);
    expect(report.totalCost).toBeCloseTo(0.1);
  });

  test("cache ratio uses input plus cacheRead", () => {
    const report = analyzeCosts([
      assistantTurn(0.1, ["read"], { input: 100, cacheRead: 900 }),
    ]);
    expect(report.cacheRatio).toBeCloseTo(0.9);
  });

  test("top tools sorted by attributed cost, capped at six", () => {
    const turns = [];
    for (let i = 0; i < 8; i++) {
      turns.push(assistantTurn(0.01 * (i + 1), [`tool${i}`]));
    }
    turns.push(assistantTurn(1.0, ["bash"]));
    const report = analyzeCosts(turns);
    expect(report.topTools[0]!.name).toBe("bash");
    expect(report.topTools.length).toBeLessThanOrEqual(6);
  });
});
