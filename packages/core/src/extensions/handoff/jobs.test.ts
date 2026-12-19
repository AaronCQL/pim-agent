import { expect, test } from "bun:test";

import { Jobs } from "../../jobs/Jobs";
import { usePimHome } from "../../shared/fixtures/home";
import { until } from "../../shared/fixtures/wait";
import { startParent } from "../subagent/fixtures/parent";
import handoff from "./index";

usePimHome("pim-handoff-jobs-");

test("a question sent during handoff reaches the fresh parent and its steer resumes the same child", async () => {
  const jobs = new Jobs();
  let reply: Promise<string> | undefined;
  const parent = await startParent({
    jobs,
    extensions: [handoff],
    script: (request, index) => {
      if (index === 0) {
        return { spawn: ["review"] };
      }
      if (index === 1) {
        reply = parent.children
          .get("review")!
          .notify("Check the old API?", true);
        return {
          call: {
            id: "save",
            name: "handoff",
            arguments: { note: "S1 is reviewing the parser" },
          },
        };
      }
      if (
        JSON.stringify(request.messages.at(-1)).includes("Check the old API?")
      ) {
        return {
          call: {
            id: "reply",
            name: "subagent",
            arguments: { action: "steer", id: "S1", message: "Yes, please" },
          },
        };
      }
      return { text: "ok" };
    },
  });
  try {
    await parent.session.prompt(`original task ${"a".repeat(184_000)}`);
    const resumed = JSON.stringify(parent.requests.at(-1)?.messages);
    expect(resumed).toContain("S1 is reviewing the parser");
    expect(resumed).not.toContain("original task");
    expect(resumed.match(/Check the old API\?/gu)).toHaveLength(1);
    expect(jobs.list(parent.session.sessionId)[0]?.waitingForReply).toBeFalsy();
    expect(await reply).toBe("Yes, please");
    expect(parent.errors).toEqual([]);
  } finally {
    await parent.dispose();
  }
});

test("a result and a steer arriving during an automatic handoff survive the context reset", async () => {
  const jobs = new Jobs();
  const parent = await startParent({
    jobs,
    extensions: [handoff],
    script: async (_request, index) => {
      if (index === 0) {
        return { spawn: ["review"] };
      }
      if (index === 1) {
        parent.children.get("review")!.finish("Found a missing null check");
        await until(
          () => jobs.hasPending(parent.session.sessionId),
          "the child result"
        );
        await parent.session.steer("Also check memory usage");
        return {
          call: {
            id: "save",
            name: "handoff",
            arguments: { note: "S1 is reviewing the parser" },
          },
        };
      }
      return { text: "ok" };
    },
  });
  try {
    await parent.session.prompt(`original task ${"a".repeat(184_000)}`);
    const resumed = JSON.stringify(parent.requests.at(-1)?.messages);
    expect(resumed).toContain("S1 is reviewing the parser");
    expect(resumed).not.toContain("original task");
    expect(resumed).toContain("Also check memory usage");
    expect(resumed.match(/Found a missing null check/gu)).toHaveLength(1);
    expect(parent.results("review")).toHaveLength(1);
    expect(parent.errors).toEqual([]);
  } finally {
    await parent.dispose();
  }
});
