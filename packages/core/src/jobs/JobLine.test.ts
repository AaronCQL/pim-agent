import { expect, test } from "bun:test";

import { JobLine } from "./JobLine";
import type { JobView } from "./Jobs";

const job: JobView = {
  id: "call-1",
  kind: "subagent",
  handle: "j1",
  title: "fix\r\nthe\tbug\x07",
  startedAt: 0,
  turns: 4,
  cost: 0.123,
};

test("parts are the handle, the usage stats and the elapsed time", () => {
  expect(JobLine.parts(job, 125_000)).toEqual({
    handle: "j1",
    stats: [{ text: "4 turns" }, { text: "$0.12" }],
    elapsed: "2m 5s",
  });
});

test("separating context moves the same toned span out of inline stats", () => {
  const live = { ...job, contextTokens: 70_000, contextWindow: 100_000 };
  const inline = JobLine.parts(live, 0);
  const separate = JobLine.parts(live, 0, "separate");
  expect(separate.context).toEqual({ text: "70.0%/100K", tone: "error" });
  expect(inline.stats).toEqual([...separate.stats, separate.context!]);
  expect(JobLine.parts(job, 0, "separate")).toEqual(JobLine.parts(job, 0));
});

test("the activity clock is separate from the job runtime on every surface", () => {
  const live = { ...job, activity: { label: "waiting on B3", since: 120_000 } };
  expect(JobLine.parts(live, 125_000).stats[0]?.text).toBe(
    "waiting on B3 for 5s"
  );
  expect(JobLine.text(live, 125_000)).toContain("2m 5s · waiting on B3 for 5s");
});

test("each background command has its own line and runtime", () => {
  expect(
    JobLine.background(
      [
        { handle: "B3", startedAt: 65_000, title: "bun run check" },
        { handle: "B4", startedAt: 123_000, title: "make" },
      ],
      125_000
    )
  ).toBe("B3 · 1m 0s · bun run check\nB4 · 2s · make");
});

test("waiting for reply overrides the active tool alongside usage", () => {
  const waiting = {
    ...job,
    activity: { label: "running notify", since: 0 },
    waitingForReply: true,
  };
  expect(JobLine.parts(waiting, 0).stats).toEqual([
    { text: "waiting for reply", tone: "warning" },
    { text: "4 turns" },
    { text: "$0.12" },
  ]);
});

test("usage adds the context share only when both sides are known", () => {
  const usage = { turns: 1, cost: 0 };
  const texts = (job: Parameters<typeof JobLine.usage>[0]) =>
    JobLine.usage(job).map((span) => span.text);
  expect(
    texts({ ...usage, contextTokens: 50_000, contextWindow: 1_000_000 })
  ).toEqual(["1 turn", "$0.00", "5.0%/1.0M"]);
  expect(texts({ ...usage, contextTokens: 50_000 })).toEqual([
    "1 turn",
    "$0.00",
  ]);
  expect(texts({ ...usage, contextTokens: 50_000, contextWindow: 0 })).toEqual([
    "1 turn",
    "$0.00",
  ]);
});

test("the context share is amber past 40% and red from 70%", () => {
  const tone = (contextTokens: number) =>
    JobLine.usage({ turns: 1, cost: 0, contextTokens, contextWindow: 100 })[2]
      ?.tone;
  expect(tone(40)).toBeUndefined();
  expect(tone(41)).toBe("warning");
  expect(tone(70)).toBe("error");
});

test("the model's line joins handle, elapsed, usage and a one-line title", () => {
  expect(JobLine.text(job, 125_000)).toBe(
    "- j1 · 2m 5s · 4 turns · $0.12 · fix the bug"
  );
  expect(
    JobLine.text({ ...job, contextTokens: 10_000, contextWindow: 200_000 }, 0)
  ).toBe("- j1 · 0s · 4 turns · $0.12 · 5.0%/200K · fix the bug");
});

test("handle numbers read j-handles and nothing else", () => {
  expect(JobLine.handleNumber("j12")).toBe(12);
  expect(JobLine.handleNumber("x")).toBe(0);
});
