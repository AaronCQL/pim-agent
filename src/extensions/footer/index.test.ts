import { describe, expect, test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTotalCost } from "./index";

function assistant(cost: number): unknown {
  return {
    type: "message",
    message: {
      role: "assistant",
      usage: {
        cost: {
          total: cost,
        },
      },
    },
  };
}

describe("getTotalCost", () => {
  test("sums assistant costs across all session entries", () => {
    const ctx = {
      sessionManager: {
        getEntries: () => [
          assistant(1.25),
          {
            type: "message",
            message: {
              role: "user",
            },
          },
          assistant(2.5),
        ],
      },
    } as unknown as ExtensionContext;

    expect(getTotalCost(ctx)).toBe(3.75);
  });
});

describe("getBurnRate", () => {
  function timedAssistant(cost: number, ageMs: number, now: number): unknown {
    return {
      type: "message",
      message: {
        role: "assistant",
        timestamp: now - ageMs,
        usage: {
          cost: { total: cost },
        },
      },
    };
  }

  test("normalizes trailing-window cost to dollars per hour", async () => {
    const { getBurnRate } = await import("./index");
    const now = 1_800_000_000_000;
    const ctx = {
      sessionManager: {
        getEntries: () => [timedAssistant(1.5, 5 * 60 * 1000, now)],
      },
    } as unknown as ExtensionContext;

    // $1.50 in the last 15 minutes = $6/hour.
    expect(getBurnRate(ctx, now)).toBeCloseTo(6, 5);
  });

  test("ignores assistant messages outside the window", async () => {
    const { getBurnRate } = await import("./index");
    const now = 1_800_000_000_000;
    const ctx = {
      sessionManager: {
        getEntries: () => [
          timedAssistant(10, 30 * 60 * 1000, now),
          timedAssistant(0.25, 2 * 60 * 1000, now),
        ],
      },
    } as unknown as ExtensionContext;

    expect(getBurnRate(ctx, now)).toBeCloseTo(1, 5);
  });

  test("is zero for a fresh session", async () => {
    const { getBurnRate } = await import("./index");
    const ctx = {
      sessionManager: { getEntries: () => [] },
    } as unknown as ExtensionContext;

    expect(getBurnRate(ctx)).toBe(0);
  });
});
