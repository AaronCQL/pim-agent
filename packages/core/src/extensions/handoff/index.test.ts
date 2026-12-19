import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Type } from "typebox";

import { Jobs } from "../../jobs/Jobs";
import { AutoHandoff } from "../../shared/AutoHandoff";
import {
  startParent,
  type Parent,
  type Reply,
} from "../subagent/fixtures/parent";
import { usePimHome } from "../../shared/fixtures/home";
import handoff from "./index";

usePimHome("pim-handoff-");

let parents: Parent[] = [];

afterEach(async () => {
  await Promise.all(parents.map((parent) => parent.dispose()));
  parents = [];
});

const INSTRUCTION = "Your conversation is about to be cleared";

const NOTE = "Fix the flaky test in `a.test.ts`; the retry idea is a dead end.";

const handOff: Reply = {
  call: { id: "call-1", name: "handoff", arguments: { note: NOTE } },
};

async function start(
  replies: readonly Reply[],
  extensions: readonly ExtensionFactory[] = []
): Promise<Parent> {
  const parent = await startParent({
    jobs: new Jobs(),
    script: (_request, index) => replies[index] ?? { text: "ok" },
    extensions: [...extensions, handoff],
  });
  parents.push(parent);
  return parent;
}

function sent(parent: Parent, index: number): string {
  return JSON.stringify(parent.requests[index]?.messages);
}

test("/handoff carries on from only the note, keeping the whole transcript", async () => {
  const parent = await start([{ text: "hello there" }, handOff]);
  const { session } = parent;
  await session.prompt("say hello");
  await session.prompt("/handoff the tests");
  expect(parent.requests).toHaveLength(2);
  expect(sent(parent, 1)).toContain("focus on: the tests");
  expect(sent(parent, 1)).toContain(INSTRUCTION);

  await session.prompt("carry on");

  const resumed = sent(parent, 2);
  expect(resumed).toContain("the retry idea is a dead end");
  expect(resumed).toContain("carry on");
  expect(resumed).not.toContain("say hello");
  expect(resumed).not.toContain("hello there");
  expect(resumed).not.toContain(INSTRUCTION);
  const shown = JSON.stringify(session.sessionManager.getBranch());
  expect(shown).toContain("say hello");
  expect(shown).toContain('"tokensAfter"');
  expect(parent.errors).toEqual([]);
});

test("a handoff the model declines leaves the context as it was, without the instruction", async () => {
  const parent = await start([{ text: "hello there" }, { text: "no" }]);
  const { session } = parent;
  await session.prompt("say hello");
  await session.prompt("/handoff");
  await session.prompt("carry on");

  const resumed = sent(parent, 2);
  expect(resumed).toContain("say hello");
  expect(resumed).not.toContain(INSTRUCTION);
  expect(parent.errors).toEqual([]);
});

test("the tool refuses a handoff nobody asked for", async () => {
  const parent = await start([handOff]);
  await parent.session.prompt("say hello");

  expect(sent(parent, 1)).toContain("only when the user asks");
  expect(sent(parent, 1)).toContain("say hello");
});

const large = `old context ${"a".repeat(184_000)}`;
const spawn: Reply = { spawn: ["worker"] };

test("automatic handoff between tool batches continues in the same run", async () => {
  const parent = await start([spawn, handOff, { text: "done" }]);
  await parent.session.prompt(large);
  expect(parent.errors).toEqual([]);
  expect(parent.requests).toHaveLength(3);
  expect(sent(parent, 1)).toContain(INSTRUCTION);
  expect(sent(parent, 1)).toContain("worker");
  expect(sent(parent, 2)).toContain(NOTE);
  expect(sent(parent, 2)).not.toContain("old context");
  expect(sent(parent, 2)).not.toContain(INSTRUCTION);
});

test("the separate handoff request omits images from the previous context", async () => {
  const parent = await start([spawn, handOff]);
  await parent.session.sendCustomMessage({
    customType: "image",
    display: false,
    content: [{ type: "image", mimeType: "image/png", data: "cHJpdmF0ZQ==" }],
  });
  await parent.session.prompt(large);
  expect(sent(parent, 1)).toContain("[image omitted from handoff]");
  expect(sent(parent, 1)).not.toContain("cHJpdmF0ZQ==");
  expect(parent.errors).toEqual([]);
});

test("automatic handoff waits for the next prompt and preserves it and idle delivery", async () => {
  const parent = await start([{ text: "done" }, handOff]);
  const { session } = parent;
  await session.prompt(large);
  expect(parent.requests).toHaveLength(1);
  await session.sendCustomMessage({
    customType: "job",
    content: "finished job",
    display: false,
  });
  await session.prompt("new task");
  expect(parent.errors).toEqual([]);
  expect(sent(parent, 1)).toContain(INSTRUCTION);
  expect(sent(parent, 1)).not.toContain("new task");
  expect(sent(parent, 1)).not.toContain("finished job");
  await session.prompt("again");
  for (const index of [2, 3]) {
    expect(sent(parent, index)).toContain(NOTE);
    expect(sent(parent, index)).not.toContain("old context");
    expect(sent(parent, index)).toContain("finished job");
    expect(sent(parent, index)).toContain("new task");
  }
});

test("prompt replay keeps a stop-marked tool call with its result", async () => {
  const parent = await start([{ text: "done" }, handOff]);
  const { session } = parent;
  await session.prompt(large);
  const answer = session.messages.at(-1);
  if (answer?.role !== "assistant") {
    throw new Error("missing answer");
  }
  session.sessionManager.appendMessage({
    ...answer,
    stopReason: "stop",
    content: [
      { type: "text", text: "checking" },
      { type: "toolCall", id: "lookup", name: "read", arguments: {} },
    ],
  });
  session.sessionManager.appendMessage({
    role: "toolResult",
    toolCallId: "lookup",
    toolName: "read",
    content: [{ type: "text", text: "lookup result" }],
    isError: false,
    timestamp: Date.now(),
  });
  await session.prompt("next task");
  expect(sent(parent, 1)).toContain(INSTRUCTION);
  expect(sent(parent, 1)).not.toContain("checking");
  expect(sent(parent, 2)).toContain(NOTE);
  expect(sent(parent, 2)).toContain("checking");
  expect(sent(parent, 2)).toContain("lookup result");
  expect(parent.errors).toEqual([]);
});

const fill: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "fill",
    label: "Fill",
    description: "Return a large result",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: large }], details: undefined };
    },
  });
};

test("automatic handoff re-arms for consecutive large batches, replacing prior summaries", async () => {
  const parent = await start(
    [
      { text: "done" },
      handOff,
      { call: { id: "first", name: "fill", arguments: {} } },
      {
        call: {
          id: "note2",
          name: "handoff",
          arguments: { note: "second summary" },
        },
      },
      { call: { id: "second", name: "fill", arguments: {} } },
      {
        call: {
          id: "note3",
          name: "handoff",
          arguments: { note: "third summary" },
        },
      },
    ],
    [fill]
  );
  await parent.session.prompt(large);
  await parent.session.prompt("new task");
  expect(parent.errors).toEqual([]);
  expect(parent.requests).toHaveLength(7);
  expect(sent(parent, 3)).toContain("new task");
  expect(sent(parent, 3)).toContain(NOTE);
  expect(sent(parent, 4)).toContain("second summary");
  expect(sent(parent, 4)).not.toContain(NOTE);
  expect(sent(parent, 6)).toContain("third summary");
  expect(sent(parent, 6)).not.toContain("second summary");
  expect(sent(parent, 6)).not.toContain("old context");
  const summaries = parent.session.sessionManager
    .getBranch()
    .filter((e) => e.type === "compaction");
  expect(summaries.map((e) => e.summary.split("\n\n").at(-1))).toEqual([
    NOTE,
    "second summary",
    "third summary",
  ]);
  expect(summaries.every((e) => e.usage !== undefined)).toBe(true);
});

test("automatic handoff never executes unexpected calls or retries every batch", async () => {
  const parent = await start([
    spawn,
    { spawn: ["unexpected"] },
    { spawn: ["other"] },
  ]);
  await parent.session.prompt(large);
  expect(parent.requests).toHaveLength(4);
  expect(parent.children.has("unexpected")).toBe(false);
  expect(sent(parent, 3)).toContain("old context");
  expect(sent(parent, 3)).not.toContain(INSTRUCTION);
  expect(parent.errors).toEqual([]);
});

test("a failed prompt handoff can retry after the next tool batch", async () => {
  const parent = await start([
    { text: "done" },
    { text: "no note" },
    spawn,
    handOff,
  ]);
  await parent.session.prompt(large);
  await parent.session.prompt("check progress");
  expect(sent(parent, 2)).toContain("old context");
  expect(sent(parent, 3)).toContain("check progress");
  expect(sent(parent, 4)).toContain(NOTE);
  expect(sent(parent, 4)).not.toContain("old context");
  expect(parent.errors).toEqual([]);
});

test("automatic handoff does not commit a preview on a failed request", async () => {
  const parent = await start([{ text: "done" }, handOff, { status: 400 }]);
  await parent.session.prompt(large);
  await parent.session.prompt("keep this");
  expect(sent(parent, 2)).toContain(NOTE);
  const messages = JSON.stringify(
    parent.session.sessionManager.buildSessionProjection().messages
  );
  expect(messages).toContain("old context");
  expect(messages).toContain("keep this");
  expect(messages).not.toContain(NOTE);
  expect(parent.errors).toEqual([]);
});

for (const trigger of ["deadline", "session abort"]) {
  test(`automatic handoff releases a hung summary on ${trigger}`, async () => {
    const deadline = new AbortController();
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const parent = await start(
      [spawn],
      [
        (pi) => {
          pi.on("turn_end", (event, ctx) => {
            if (event.toolResults.length) {
              timer.mockClear().mockReturnValueOnce(deadline.signal);
              spyOn(ctx.modelRegistry, "streamSimple").mockImplementationOnce(
                (_model, _context, options) => {
                  started.resolve(options?.signal);
                  return createAssistantMessageEventStream();
                }
              );
            }
          });
        },
      ]
    );
    const timer = spyOn(AbortSignal, "timeout");
    try {
      const run = parent.session.prompt(large);
      const signal = await started.promise;
      expect(signal?.aborted).toBe(false);
      expect(timer).toHaveBeenCalledWith(300_000);
      if (trigger === "deadline") {
        deadline.abort();
      } else {
        await parent.session.abort();
      }
      await run;
      expect(signal?.aborted).toBe(true);
      if (trigger === "deadline") {
        expect(sent(parent, 1)).toContain("old context");
        expect(sent(parent, 1)).toContain("worker");
        expect(sent(parent, 1)).not.toContain(INSTRUCTION);
      } else {
        expect(parent.requests).toHaveLength(1);
      }
      expect(parent.errors).toEqual([]);
    } finally {
      timer.mockRestore();
    }
  });
}

test("automatic handoff falls back to native compaction on a thrown stream error", async () => {
  let failed = false;
  const parent = await start(
    [
      { text: "first response" },
      { call: { id: "full", name: "fill", arguments: {} } },
    ],
    [
      fill,
      (pi) => {
        pi.on("turn_end", (event, ctx) => {
          if (!event.toolResults.length) {
            return;
          }
          spyOn(ctx.modelRegistry, "streamSimple").mockImplementationOnce(
            () => {
              failed = true;
              throw new Error("provider failed");
            }
          );
        });
        pi.on("session_before_compact", (event) => ({
          compaction: {
            summary: "native summary",
            firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
          },
        }));
      },
    ]
  );
  await parent.session.prompt("a".repeat(20_000));
  await parent.session.prompt("fill the window");
  expect(failed).toBe(true);
  expect(parent.errors).toEqual([]);
  expect(sent(parent, 2)).toContain("native summary");
});

test("automatic handoff honors per-model disable", async () => {
  await AutoHandoff.set("test/echo", false);
  try {
    const parent = await start([spawn]);
    await parent.session.prompt(large);
    await parent.session.prompt("again");
    expect(parent.requests).toHaveLength(3);
    expect(sent(parent, 2)).toContain("old context");
    expect(parent.errors).toEqual([]);
  } finally {
    await AutoHandoff.set("test/echo", null);
  }
});

test("manual handoff replaces the automatic summary without triggering a continuation", async () => {
  const parent = await start([
    spawn,
    handOff,
    { text: "done" },
    {
      call: {
        id: "manual",
        name: "handoff",
        arguments: { note: "replacement" },
      },
    },
  ]);
  await parent.session.prompt(large);
  await parent.session.prompt("/handoff focus");
  expect(parent.requests).toHaveLength(4);
  expect(sent(parent, 3)).toContain("focus on: focus");
  await parent.session.prompt("continue");
  expect(sent(parent, 4)).toContain("replacement");
  expect(sent(parent, 4)).not.toContain(NOTE);
  expect(parent.errors).toEqual([]);
});

test("automatic handoff checks a queued follow-up without summarizing it", async () => {
  const parent = await start(
    [{ text: "done" }, handOff],
    [
      (pi) => {
        let queued = false;
        pi.on("turn_end", () => {
          if (!queued) {
            queued = true;
            pi.sendUserMessage("queued task", { deliverAs: "followUp" });
          }
        });
      },
    ]
  );
  await parent.session.prompt(large);
  expect(parent.errors).toEqual([]);
  expect(parent.requests).toHaveLength(3);
  expect(sent(parent, 1)).toContain(INSTRUCTION);
  expect(sent(parent, 1)).not.toContain("queued task");
  expect(sent(parent, 2)).toContain(NOTE);
  expect(sent(parent, 2)).toContain("queued task");
});
