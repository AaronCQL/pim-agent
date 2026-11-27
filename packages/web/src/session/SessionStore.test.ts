import "../test/dom";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { flush } from "solid-js";

import type { ToolView } from "#core/view/ViewBlock";
import type {
  DurableEvent,
  ResponseEvent,
  SearchHitView,
  ServerEvent,
  SessionSummaryView,
} from "#protocol/ServerEvent";
import { job, jobs, notice, result, spawnView, statusView } from "../test/jobs";
import { buildRows, toRows, type ToolRow } from "../transcript/rows";
import { SessionStore } from "./SessionStore";

const VIEW = { title: [{ kind: "text" as const, text: "x" }] };

function store(): SessionStore {
  return new SessionStore({ url: "ws://127.0.0.1:1", pickerDebounceMs: 0 });
}

function feed(target: SessionStore, ...events: readonly ServerEvent[]): void {
  for (const event of events) {
    target.ingest(event);
  }
  flush();
}

function rows(target: SessionStore) {
  return toRows(target.state.durable, target.trailing(), target.state.live);
}

function painted(
  target: SessionStore,
  ...frames: readonly (readonly ServerEvent[])[]
): readonly (readonly string[])[] {
  return frames.map((frame) => {
    feed(target, ...frame);
    return rows(target).map((row) => row.id);
  });
}

function toolRow(target: SessionStore, callId: string): ToolRow | undefined {
  const row = rows(target).find((candidate) => candidate.id === callId);
  return row?.kind === "tool" ? row : undefined;
}

function attached(sessionId: string, head = 0, start = 0): ServerEvent {
  return {
    type: "attached",
    sessionId,
    cwd: "/repo",
    head,
    start,
    pimVersion: "1.2.3",
    piVersion: "0.9.0",
  };
}

describe("the in-flight bucket", () => {
  test("accumulates deltas and is superseded by the durable message", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "Hel" },
      { type: "text_delta", messageId: "live-1", delta: "lo" }
    );

    expect(rows(target)).toEqual([
      {
        kind: "message",
        id: "live-1",
        role: "assistant",
        text: "Hello",
        timestamp: 0,
        streaming: true,
      },
    ]);

    feed(
      target,
      {
        seq: 7,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "Hello",
        timestamp: 0,
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" }
    );

    expect(target.state.live).toEqual([]);
    expect(rows(target).map((row) => row.id)).toEqual(["m1"]);
  });

  test("a landed message keeps the row id it streamed under", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "Hello" },
      {
        seq: 7,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "Hello",
        timestamp: 0,
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" }
    );

    const landed = buildRows(target.state.durable, target.state.streamedAs);
    expect(landed.rows.map((row) => row.id)).toEqual(["live-1"]);

    // A new server stream counts its live ids from 1 again.
    feed(target, attached("s1"));
    expect(target.state.streamedAs).toEqual({});
  });

  // Regression: pi writes every step's entries at turn end, so until then
  // earlier steps' prose exists only in live.
  test("keeps the prose of every step of a multi-step turn", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "thinking_delta", messageId: "live-1", delta: "I should look." },
      { type: "text_delta", messageId: "live-1", delta: "Reading the file." },
      {
        type: "tool_call",
        callId: "c1",
        name: "read",
        messageId: "live-1",
        view: VIEW,
      },
      { type: "tool_end", callId: "c1", view: VIEW, isError: false },
      { type: "message_start", role: "assistant", messageId: "live-2" },
      { type: "text_delta", messageId: "live-2", delta: "It reads fine." }
    );

    expect(rows(target)).toMatchObject([
      {
        kind: "message",
        id: "live-1",
        text: "Reading the file.",
        thinking: "I should look.",
        streaming: true,
      },
      { kind: "tool", id: "c1", isPartial: false },
      {
        kind: "message",
        id: "live-2",
        text: "It reads fine.",
        streaming: true,
      },
    ]);
  });

  test("the durable log retires the live message it names, and only that one", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "one" },
      { type: "message_start", role: "assistant", messageId: "live-2" },
      { type: "text_delta", messageId: "live-2", delta: "two" },
      {
        seq: 5,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "one",
        timestamp: 0,
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" }
    );

    expect(rows(target).map((row) => row.id)).toEqual(["m1", "live-2"]);

    feed(target, {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "off",
      cost: 0,
      status: "idle",
    });

    expect(target.state.live).toEqual([]);
  });

  // A step's calls stream after its message ends, so the bucket can run ahead of the log.
  test("retires by name, not by age, when the bucket has run ahead", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "one" },
      {
        seq: 5,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "one",
        timestamp: 0,
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" },
      { type: "message_start", role: "assistant", messageId: "live-2" },
      { type: "message_start", role: "assistant", messageId: "live-3" },
      { type: "text_delta", messageId: "live-3", delta: "three" },
      {
        seq: 6,
        type: "message",
        messageId: "m2",
        role: "assistant",
        text: "three",
        timestamp: 0,
      },
      { type: "message_retire", messageId: "live-3", replacedBy: "m2" }
    );

    expect(rows(target).map((row) => row.id)).toEqual(["m1", "m2"]);
  });

  test("a live tool merges onto the durable call and the result wins", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      {
        seq: 4,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "",
        timestamp: 0,
        toolCalls: [{ callId: "c1", name: "shell", view: VIEW }],
      },
      {
        type: "tool_call",
        callId: "c1",
        name: "shell",
        messageId: "live-1",
        view: VIEW,
      },
      {
        type: "tool_update",
        callId: "c1",
        view: { ...VIEW, summary: [{ kind: "text", text: "running" }] },
      }
    );

    const streaming = rows(target);
    expect(streaming).toHaveLength(1);
    expect(streaming[0]?.kind === "tool" && streaming[0].isPartial).toBe(true);
    expect(streaming[0]?.kind === "tool" && streaming[0].view.summary).toEqual([
      { kind: "text", text: "running" },
    ]);

    feed(target, {
      seq: 5,
      type: "tool_result",
      callId: "c1",
      name: "shell",
      view: { ...VIEW, summary: [{ kind: "text", text: "done" }] },
      isError: false,
    });

    expect(target.state.live.flatMap((message) => message.tools)).toEqual([]);
    const settled = rows(target);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.kind === "tool" && settled[0].isPartial).toBe(false);
  });

  // Pi writes the step before its call's result; in between, only the live
  // view is settled.
  test("a call settled live stays settled across the retire of its message", () => {
    const target = store();
    const settled = {
      ...VIEW,
      summary: [{ kind: "text" as const, text: "12 lines" }],
      body: [{ kind: "text" as const, text: "the output" }],
    };
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "Let me look." },
      {
        type: "tool_call",
        callId: "c1",
        name: "read",
        messageId: "live-1",
        view: VIEW,
      },
      { type: "tool_end", callId: "c1", view: settled, isError: false },
      {
        seq: 7,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "Let me look.",
        timestamp: 0,
        toolCalls: [{ callId: "c1", name: "read", view: VIEW }],
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" }
    );

    expect(rows(target).map((row) => row.id)).toEqual(["m1", "c1"]);
    expect(toolRow(target, "c1")?.isPartial).toBe(false);
    expect(toolRow(target, "c1")?.view.summary).toEqual(settled.summary);
    expect(toolRow(target, "c1")?.view.body).toEqual(settled.body);

    feed(target, {
      seq: 8,
      type: "tool_result",
      callId: "c1",
      name: "read",
      view: settled,
      isError: false,
    });
    expect(target.state.live).toEqual([]);
    expect(rows(target).map((row) => row.id)).toEqual(["m1", "c1"]);
  });

  // The step, its retire and its result can land in one batch.
  test("a step written, retired and answered in one batch leaves nothing live", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "Let me look." },
      {
        type: "tool_call",
        callId: "c1",
        name: "read",
        messageId: "live-1",
        view: VIEW,
      },
      { type: "tool_end", callId: "c1", view: VIEW, isError: false }
    );

    feed(
      target,
      {
        seq: 7,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "Let me look.",
        timestamp: 0,
        toolCalls: [{ callId: "c1", name: "read", view: VIEW }],
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" },
      {
        seq: 8,
        type: "tool_result",
        callId: "c1",
        name: "read",
        view: VIEW,
        isError: false,
      }
    );

    expect(target.state.live).toEqual([]);
    expect(rows(target).map((row) => row.id)).toEqual(["m1", "c1"]);
  });

  // Pi closes a message before running its calls, so their updates can
  // arrive after the retire.
  test("a call still running when its message retires keeps streaming", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      {
        type: "tool_call",
        callId: "c1",
        name: "bash",
        messageId: "live-1",
        view: VIEW,
      },
      {
        seq: 7,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "",
        timestamp: 0,
        toolCalls: [{ callId: "c1", name: "bash", view: VIEW }],
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" },
      {
        type: "tool_update",
        callId: "c1",
        view: { ...VIEW, summary: [{ kind: "text", text: "running" }] },
      }
    );

    expect(toolRow(target, "c1")?.isPartial).toBe(true);
    expect(toolRow(target, "c1")?.view.summary).toEqual([
      { kind: "text", text: "running" },
    ]);

    feed(target, {
      type: "tool_end",
      callId: "c1",
      view: { ...VIEW, summary: [{ kind: "text", text: "done" }] },
      isError: false,
    });

    expect(toolRow(target, "c1")?.isPartial).toBe(false);
    expect(toolRow(target, "c1")?.view.summary).toEqual([
      { kind: "text", text: "done" },
    ]);
  });

  test("the retired shell draws nothing of its own and holds its calls in place", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "one" },
      {
        type: "tool_call",
        callId: "c1",
        name: "read",
        messageId: "live-1",
        view: VIEW,
      },
      {
        seq: 7,
        type: "message",
        messageId: "m1",
        role: "assistant",
        text: "one",
        timestamp: 0,
        toolCalls: [{ callId: "c1", name: "read", view: VIEW }],
      },
      { type: "message_retire", messageId: "live-1", replacedBy: "m1" },
      { type: "message_start", role: "assistant", messageId: "live-2" },
      { type: "text_delta", messageId: "live-2", delta: "two" }
    );

    expect(rows(target).map((row) => row.id)).toEqual(["m1", "c1", "live-2"]);
  });

  // Drawing the step twice would make the scroll jump.
  test("the handoff to the log never paints a step twice", () => {
    const target = store();

    expect(
      painted(
        target,
        [attached("s1")],
        [{ type: "message_start", role: "assistant", messageId: "live-1" }],
        [{ type: "text_delta", messageId: "live-1", delta: "Let me look." }],
        [
          {
            seq: 7,
            type: "message",
            messageId: "m1",
            role: "assistant",
            text: "Let me look.",
            timestamp: 0,
          },
          { type: "message_retire", messageId: "live-1", replacedBy: "m1" },
        ]
      )
    ).toEqual([[], [], ["live-1"], ["m1"]]);
  });

  test("re-attaching to the same session keeps the log and drops the bucket", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { seq: 3, type: "notice", severity: "info", text: "hi" },
      { type: "text_delta", messageId: "live-1", delta: "partial" }
    );

    feed(target, attached("s1", 3));

    expect(target.state.durable).toHaveLength(1);
    expect(target.state.live).toEqual([]);
  });

  test("attaching to another session drops the log with it", () => {
    const target = store();
    feed(target, attached("s1"), {
      seq: 3,
      type: "notice",
      severity: "info",
      text: "hi",
    });

    feed(target, attached("s2"));

    expect(target.state.durable).toEqual([]);
    expect(target.state.sessionId).toBe("s2");
  });
});

describe("the optimistic echo", () => {
  test("is dropped by the durable user message that carries its text", () => {
    const target = store();
    feed(target, attached("s1"));
    void target.prompt("look at @src/x.ts");
    flush();

    expect(target.state.optimistic).toHaveLength(1);
    const echoed = rows(target);
    expect(echoed[0]?.kind === "message" && echoed[0].text).toBe(
      "look at @src/x.ts"
    );

    feed(target, {
      seq: 2,
      type: "message",
      messageId: "m1",
      role: "user",
      text: "look at @src/x.ts\n\n/srv/attachments/a.png",
      timestamp: 0,
    });

    expect(target.state.optimistic).toEqual([]);
    expect(rows(target)).toHaveLength(1);
  });

  test("survives a user message another surface sent", () => {
    const target = store();
    feed(target, attached("s1"));
    void target.prompt("mine");
    flush();

    feed(target, {
      seq: 2,
      type: "message",
      messageId: "m1",
      role: "user",
      text: "from the terminal",
      timestamp: 0,
    });

    expect(target.state.optimistic.map((row) => row.text)).toEqual(["mine"]);
  });

  test("one whose durable text was expanded is cleared once the turn goes idle", async () => {
    const target = store();
    target.client.send = (async () => ({
      type: "response",
      id: "1",
      success: true,
    })) as typeof target.client.send;
    const state = (status: "idle" | "streaming") => ({
      type: "session_state" as const,
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "medium",
      cost: 0,
      status,
    });
    feed(target, attached("s1"), state("idle"));
    await target.prompt("/review");
    flush();

    feed(target, state("streaming"), {
      seq: 2,
      type: "message",
      messageId: "m1",
      role: "user",
      text: "Review the staged changes.",
      timestamp: 0,
    });
    expect(target.state.optimistic).toHaveLength(1);

    feed(target, state("idle"));

    expect(target.state.optimistic).toEqual([]);
  });

  test("one queued into a running turn waits below it", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      {
        type: "session_state",
        writable: true,
        cwd: "/repo",
        model: "sonnet",
        thinking: "medium",
        cost: 0,
        status: "tool",
      },
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "working on it" }
    );
    void target.prompt("actually, use the other file");
    flush();

    expect(
      rows(target).map((row) => (row.kind === "message" ? row.text : row.kind))
    ).toEqual(["working on it", "actually, use the other file"]);
  });

  test("a second message into the same turn joins the first, one card", () => {
    const target = store();
    feed(target, attached("s1"), {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "medium",
      cost: 0,
      status: "tool",
    });
    void target.prompt("use the other file");
    void target.prompt("and mention the tide");
    flush();

    expect(target.state.optimistic).toHaveLength(1);
    expect(
      rows(target).map((row) => row.kind === "message" && row.text)
    ).toEqual(["use the other file\n\nand mention the tide"]);
  });
});

test("session_state lands on the fields the sidebar and composer paint", () => {
  const target = store();
  feed(target, attached("s1"), {
    type: "session_state",
    writable: true,
    cwd: "/repo",
    model: "sonnet",
    thinking: "medium",
    cost: 0.5,
    status: "streaming",
    tps: 42,
    contextPercent: 20.2,
    contextWindow: 1_000_000,
    branch: "trunk",
    dirtyCount: 3,
    behind: 2,
  });

  expect(target.state.agent).toBe("streaming");
  expect(target.state.model).toBe("sonnet");
  expect(target.state.contextPercent).toBe(20.2);
  expect(target.state.contextWindow).toBe(1_000_000);
  expect(target.state.branch).toBe("trunk");
  expect(target.state.dirtyCount).toBe(3);
  expect(target.state.behind).toBe(2);
  expect(target.isBusy()).toBe(true);
});

describe("switching", () => {
  test("the session already on screen is not re-attached", async () => {
    const target = store();
    const asked: string[] = [];
    target.client.attachTo = async ({ sessionId }) => {
      asked.push(sessionId ?? "");
      return { type: "response", id: "1", success: true };
    };

    feed(target, attached("s1"));
    await target.switchTo("s1");
    expect(asked).toEqual([]);

    await target.switchTo("s2");
    expect(asked).toEqual(["s2"]);
  });

  test("the transcript is hidden from the click until the log has landed", async () => {
    const target = store();
    target.client.attachTo = async () => ({
      type: "response",
      id: "1",
      success: true,
    });

    feed(target, attached("s1"));
    await target.switchTo("s2");
    expect(target.state.loading).toBe(true);

    feed(target, attached("s2", 9));
    expect(target.state.loading).toBe(true);

    feed(
      target,
      { seq: 9, type: "notice", severity: "info", text: "hi" },
      {
        type: "session_state",
        writable: true,
        cwd: "/repo",
        model: "sonnet",
        thinking: "off",
        cost: 0,
        status: "idle",
      }
    );
    expect(target.state.loading).toBe(false);
  });

  test("a reconnect to the session on screen draws no curtain", () => {
    const target = store();
    feed(target, attached("s1", 4), {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "off",
      cost: 0,
      status: "idle",
    });

    feed(target, attached("s1", 6));
    expect(target.state.loading).toBe(false);
  });
});

function historyMessage(
  seq: number,
  text = `message ${seq}`
): Extract<DurableEvent, { type: "message" }> {
  return {
    seq,
    type: "message",
    messageId: `m${seq}`,
    role: "user",
    text,
    timestamp: 0,
  };
}

function historyPage(
  start: number,
  ...events: readonly DurableEvent[]
): ResponseEvent {
  return {
    type: "response",
    id: "history",
    success: true,
    history: { start, events },
  };
}

for (const kind of ["session", "subagent"] as const) {
  describe(`${kind} history`, () => {
    const callId = kind === "subagent" ? "child" : undefined;

    async function open() {
      const target = store();
      const sent = spyOn(target.client, "send").mockResolvedValue({
        type: "response",
        id: "watch",
        success: true,
      });
      const latest = [historyMessage(20), historyMessage(29)];
      if (callId === undefined) {
        feed(target, attached("s1", 29, 12), ...latest);
      } else {
        feed(target, attached("s1"));
        const watching = target.watch(callId);
        feed(target, {
          type: "subagent_events",
          callId,
          watchId: sent.mock.calls[0]![0].id!,
          start: 12,
          events: latest,
        });
        await watching;
        flush();
        expect(sent).toHaveBeenCalledWith({
          type: "watch_subagent",
          id: target.state.subagent?.watchId,
          sessionId: "s1",
          callId,
          fromSeq: 0,
        });
      }
      sent.mockClear();
      return {
        target,
        sent,
        transcript: () =>
          callId === undefined ? target.state : target.state.subagent,
        command: (through: number) => ({
          type: "history" as const,
          sessionId: "s1",
          ...(callId === undefined ? {} : { callId }),
          through,
        }),
      };
    }

    test("prepends sparse pages through the old start until zero", async () => {
      const { target, sent, transcript, command } = await open();
      expect(transcript()?.start).toBe(12);
      const attachment = {
        name: "a.png",
        url: "/attachment/a.png",
        isImage: true,
      };
      sent
        .mockResolvedValueOnce(
          historyPage(4, historyMessage(9), historyMessage(12))
        )
        .mockResolvedValueOnce(
          historyPage(
            0,
            {
              ...historyMessage(2),
              attachments: [attachment],
            },
            historyMessage(4)
          )
        );

      await target.loadOlder(callId);
      flush();
      expect(transcript()?.start).toBe(4);
      expect(transcript()?.durable.map(({ seq }) => seq)).toEqual([
        9, 12, 20, 29,
      ]);

      await target.loadOlder(callId);
      flush();
      expect(transcript()?.start).toBe(0);
      expect(transcript()?.durable.map(({ seq }) => seq)).toEqual([
        2, 4, 9, 12, 20, 29,
      ]);
      const first = transcript()?.durable[0];
      expect(first?.type === "message" && first.attachments?.[0]?.url).toBe(
        `${target.httpUrl}${attachment.url}`
      );
      await target.loadOlder(callId);
      expect(sent.mock.calls).toEqual([[command(12)], [command(4)]]);
    });

    test("two concurrent loads send one request", async () => {
      const { target, sent, transcript, command } = await open();
      const page = Promise.withResolvers<ResponseEvent>();
      sent.mockReturnValue(page.promise);
      const first = target.loadOlder(callId);
      const second = target.loadOlder(callId);
      expect(second).toBe(first);
      expect(sent.mock.calls).toEqual([[command(12)]]);
      page.resolve(historyPage(0, historyMessage(12)));
      await Promise.all([first, second]);
      flush();
      expect(transcript()?.durable.map(({ seq }) => seq)).toEqual([12, 20, 29]);
    });

    test("drops a page that lands after switching sessions", async () => {
      const { target, sent, command } = await open();
      const page = Promise.withResolvers<ResponseEvent>();
      sent.mockReturnValue(page.promise);
      const loading = target.loadOlder(callId);
      expect(sent.mock.calls).toEqual([[command(12)]]);
      // Use the same boundary so comparing start alone cannot accept the page.
      feed(target, attached("s2", 29, 12), historyMessage(29));
      page.resolve(historyPage(0, historyMessage(12)));
      await loading;
      flush();
      expect(target.state.start).toBe(12);
      expect(target.state.durable).toEqual([historyMessage(29)]);
      expect(target.state.subagent).toBeUndefined();
    });
  });
}

test("a resume does not replace the session's held start", () => {
  const target = store();
  feed(target, attached("s1", 20, 12), historyMessage(20));
  feed(target, attached("s1", 29, 20), historyMessage(29));
  expect(target.state.start).toBe(12);
  expect(target.state.durable.map(({ seq }) => seq)).toEqual([20, 29]);
});

test("drops a page when the same session's start has moved", async () => {
  const target = store();
  const page = Promise.withResolvers<ResponseEvent>();
  target.client.send = () => page.promise;
  feed(target, attached("s1", 20, 12));
  const loading = target.loadOlder();
  feed(target, attached("s1", 29, 20), historyMessage(29));
  page.resolve(historyPage(0, historyMessage(12)));
  await loading;
  flush();
  expect(target.state.start).toBe(20);
  expect(target.state.durable).toEqual([historyMessage(29)]);
});

test("reopening the same child drops the old watch's page", async () => {
  const target = store();
  const page = Promise.withResolvers<ResponseEvent>();
  target.client.send = async ({ type }) =>
    type === "history"
      ? page.promise
      : {
          type: "response",
          id: "watch",
          success: true,
        };
  feed(target, attached("s1"));
  const tail = {
    type: "subagent_events",
    callId: "child",
    start: 12,
    events: [historyMessage(29)],
  } as const;
  await target.watch("child");
  feed(target, { ...tail, watchId: target.state.subagent!.watchId });
  const loading = target.loadOlder("child");
  target.unwatch();
  await target.watch("child");
  feed(target, { ...tail, watchId: target.state.subagent!.watchId });
  page.resolve(historyPage(0, historyMessage(12)));
  await loading;
  flush();
  expect(target.state.subagent?.start).toBe(12);
  expect(target.state.subagent?.durable).toEqual([...tail.events]);
});

test("rewatch resumes after the newest held child event, not the history boundary", async () => {
  const target = store();
  const sent = spyOn(target.client, "send").mockResolvedValue({
    type: "response",
    id: "watch",
    success: true,
  });
  feed(target, attached("s1"));
  await target.watch("child");
  const watchId = target.state.subagent!.watchId;
  feed(target, {
    type: "subagent_events",
    callId: "child",
    watchId,
    start: 12,
    events: [historyMessage(20), historyMessage(29)],
  });
  sent.mockResolvedValueOnce(historyPage(4, historyMessage(12)));
  await target.loadOlder("child");
  flush();
  expect(target.state.subagent?.start).toBe(4);
  sent.mockClear();
  sent.mockResolvedValueOnce({
    type: "response",
    id: "resume",
    success: true,
  });

  feed(target, attached("s1"));
  const rewatchId = target.state.subagent!.watchId;
  expect(rewatchId).not.toBe(watchId);
  expect(sent.mock.calls).toEqual([
    [
      {
        type: "watch_subagent",
        id: rewatchId,
        sessionId: "s1",
        callId: "child",
        fromSeq: 29,
      },
    ],
  ]);
  await Promise.resolve();
  const frame = { type: "subagent_events", callId: "child" } as const;
  feed(
    target,
    { ...frame, watchId, events: [historyMessage(30, "stale")] },
    {
      ...frame,
      watchId: rewatchId,
      events: [historyMessage(29), historyMessage(30)],
    }
  );
  expect(target.state.subagent?.start).toBe(4);
  expect(target.state.subagent?.durable).toEqual(
    [12, 20, 29, 30].map((seq) => historyMessage(seq))
  );
});

test("a delayed first frame from a closed watch cannot hide a gap in the new watch", async () => {
  const target = store();
  const sent = spyOn(target.client, "send").mockResolvedValue({
    type: "response",
    id: "watch",
    success: true,
  });
  feed(target, attached("s1"));
  await target.watch("child");
  const closedId = sent.mock.calls.at(-1)![0].id!;
  target.unwatch();
  await target.watch("child");
  const currentId = sent.mock.calls.at(-1)![0].id!;
  expect(currentId).not.toBe(closedId);

  const frame = { type: "subagent_events", callId: "child" } as const;
  const stale = {
    ...frame,
    watchId: closedId,
    start: 0,
    events: Array.from({ length: 150 }, (_, i) => historyMessage(i + 2)),
  };
  feed(target, stale);
  expect(target.state.subagent?.start).toBeUndefined();
  expect(target.state.subagent?.durable).toEqual([]);

  const tail = Array.from({ length: 150 }, (_, i) => historyMessage(i + 202));
  feed(
    target,
    { ...frame, watchId: currentId, start: 201, events: tail },
    stale
  );
  expect(target.state.subagent?.start).toBe(201);
  expect(target.state.subagent?.durable).toEqual(tail);
});

test.each([false, true])(
  "a lost watch response preserves the child (cut frame received: %s)",
  async (receivedCut) => {
    const target = store();
    const answer = Promise.withResolvers<ResponseEvent>();
    const sent = spyOn(target.client, "send")
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue({
        type: "response",
        id: "rewatch",
        success: true,
      });
    try {
      feed(target, attached("s1"));
      const watching = target.watch("child");
      const frame = {
        type: "subagent_events",
        callId: "child",
        watchId: sent.mock.calls[0]![0].id!,
        start: 12,
        events: [historyMessage(29)],
      } as const;
      expect(target.state.subagent?.start).toBeUndefined();
      if (receivedCut) {
        feed(target, frame);
      }
      expect(target.state.subagent?.start).toBe(receivedCut ? 12 : undefined);
      if (!receivedCut) {
        await target.loadOlder("child");
        expect(sent).toHaveBeenCalledTimes(1);
      }
      answer.reject(new Error("socket closed"));
      await watching;
      flush();
      expect(target.state.subagent?.durable).toEqual(
        receivedCut ? [...frame.events] : []
      );

      feed(target, attached("s1"));
      expect(sent.mock.calls.at(-1)).toEqual([
        {
          type: "watch_subagent",
          id: target.state.subagent?.watchId,
          sessionId: "s1",
          callId: "child",
          fromSeq: receivedCut ? 29 : 0,
        },
      ]);
    } finally {
      target.dispose();
    }
  }
);

test("only a refusal of the current watch request closes it", async () => {
  const target = store();
  const old = Promise.withResolvers<ResponseEvent>();
  const current = Promise.withResolvers<ResponseEvent>();
  const sent = spyOn(target.client, "send")
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(current.promise);
  try {
    feed(target, attached("s1"));
    const watching = target.watch("child");
    flush();
    feed(target, attached("s1"));
    expect(sent).toHaveBeenCalledTimes(2);
    const refusal = {
      type: "response",
      id: "watch",
      success: false,
      error: "no child log",
    } as const;
    old.resolve(refusal);
    await watching;
    flush();
    expect(target.state.subagent?.callId).toBe("child");
    expect(target.state.error).toBeUndefined();
    current.resolve(refusal);
    await Promise.resolve();
    flush();
    expect(target.state.subagent).toBeUndefined();
    expect(target.state.error).toBe("no child log");
  } finally {
    target.dispose();
  }
});

describe("unread", () => {
  test("is the server's answer, and any client reading a session clears it", async () => {
    const target = store();
    target.client.send = async () => ({
      type: "response",
      id: "1",
      success: true,
      sessions: [
        {
          sessionId: "s1",
          cwd: "/repo",
          createdAt: 0,
          settledAt: 5,
          unread: true,
        },
        { sessionId: "s2", cwd: "/repo", createdAt: 0, settledAt: 5 },
      ],
    });

    await target.listSessions();
    expect(target.isUnread("s1")).toBe(true);
    expect(target.isUnread("s2")).toBe(false);

    feed(target, { type: "session_read", sessionId: "s1" });
    expect(target.isUnread("s1")).toBe(false);
  });
});

describe("archive, names and pins", () => {
  type Sent = Record<string, unknown> & { readonly type: string };

  beforeEach(() => {
    localStorage.clear();
  });

  function row(
    sessionId: string,
    extra: Partial<SessionSummaryView> = {}
  ): SessionSummaryView {
    return { sessionId, cwd: "/repo", createdAt: 0, settledAt: 5, ...extra };
  }

  function wire(
    target: SessionStore,
    answer: { readonly success: boolean; readonly error?: string } = {
      success: true,
    }
  ): readonly Sent[] {
    const sent: Sent[] = [];
    target.client.send = (async (command: Sent) => {
      sent.push(command);
      return { type: "response", id: "1", ...answer };
    }) as typeof target.client.send;
    return sent;
  }

  function catalogue(
    target: SessionStore,
    sessions: readonly SessionSummaryView[]
  ): void {
    target.client.send = (async () => ({
      type: "response",
      id: "1",
      success: true,
      sessions,
    })) as typeof target.client.send;
  }

  test("every verb names its own row, not the session on screen", async () => {
    const target = store();
    const sent = wire(target);
    feed(target, attached("s1"));

    await target.rename("s2", "Refactor the parser");
    await target.setArchived("s3", true);
    await target.markUnread("s4", true);
    await target.setPinned("/repo", true);
    flush();

    expect(sent).toEqual([
      {
        type: "set_session_name",
        sessionId: "s2",
        value: "Refactor the parser",
      },
      { type: "set_session_archived", sessionId: "s3", value: true },
      { type: "set_session_unread", sessionId: "s4", value: true },
      { type: "set_project_pinned", cwd: "/repo", value: true },
    ]);
    expect(target.isArchived("s3")).toBe(true);
    expect(target.isUnread("s4")).toBe(true);
    expect(target.isPinned("/repo")).toBe(true);
  });

  test("a name is cleared with null, and comes back as one", async () => {
    const target = store();
    catalogue(target, [row("s1", { title: "Parser work", named: true })]);

    const { sessions: listed } = await target.listSessions();
    expect(listed[0]?.title).toBe("Parser work");
    expect(listed[0]?.named).toBe(true);
    expect(target.sessionName("s1")).toBe("Parser work");

    const sent = wire(target);
    await target.rename("s1", null);
    expect(sent).toEqual([
      { type: "set_session_name", sessionId: "s1", value: null },
    ]);
    feed(target, { type: "session_meta", sessionId: "s1", name: null });

    expect(target.sessionName("s1")).toBeUndefined();
    expect(target.state.names.s1).toBeNull();
  });

  test("a name is on the row before the server answers, and outlives a listing that raced it", async () => {
    const target = store();
    let answer: (() => void) | undefined;
    target.client.send = (async (command: Sent) => {
      if (command.type === "list_sessions") {
        return {
          type: "response",
          id: "1",
          success: true,
          sessions: [row("s1", { title: "Parser work", named: true })],
        };
      }
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return { type: "response", id: "2", success: true };
    }) as typeof target.client.send;

    const renaming = target.rename("s1", "Strings");
    flush();
    expect(target.sessionName("s1")).toBe("Strings");

    await target.listSessions();
    expect(target.sessionName("s1")).toBe("Strings");

    answer?.();
    await renaming;
  });

  test("a refused rename puts back the name the row had", async () => {
    const target = store();
    catalogue(target, [row("s1", { title: "Parser work", named: true })]);
    await target.listSessions();

    wire(target, { success: false, error: "read-only sidecar" });
    await expect(target.rename("s1", "Strings")).rejects.toThrow(
      "read-only sidecar"
    );
    flush();

    expect(target.sessionName("s1")).toBe("Parser work");
  });

  test("the refusal reaches the caller, and the guess is taken back", async () => {
    const target = store();
    wire(target, { success: false, error: "read-only sidecar" });

    await expect(target.setArchived("s1", true)).rejects.toThrow(
      "read-only sidecar"
    );
    await expect(target.markUnread("s1", true)).rejects.toThrow(
      "read-only sidecar"
    );
    await expect(target.setPinned("/repo", true)).rejects.toThrow(
      "read-only sidecar"
    );
    await expect(target.rename("s1", "Nope")).rejects.toThrow(
      "read-only sidecar"
    );
    flush();

    expect(target.isArchived("s1")).toBe(false);
    expect(target.isUnread("s1")).toBe(false);
    expect(target.isPinned("/repo")).toBe(false);
    expect(target.sessionName("s1")).toBeUndefined();
  });

  test("a broadcast patches a listing already in hand", async () => {
    const target = store();
    catalogue(target, [row("s1"), row("s2", { cwd: "/other" })]);
    const { sessions: held } = await target.listSessions();
    expect(held.map((one) => one.archived)).toEqual([undefined, undefined]);

    feed(
      target,
      {
        type: "session_meta",
        sessionId: "s1",
        archived: true,
        unread: true,
        name: "Parser work",
      },
      { type: "project_meta", cwd: "/other", pinned: true }
    );

    expect(target.isArchived("s1")).toBe(true);
    expect(target.isUnread("s1")).toBe(true);
    expect(target.sessionName("s1")).toBe("Parser work");
    expect(target.isPinned("/other")).toBe(true);
    expect(target.isPinned("/repo")).toBe(false);
    expect(target.isArchived("s2")).toBe(false);
  });

  test("a listing that raced the command does not paint the row back", async () => {
    const target = store();
    let answer: (() => void) | undefined;
    target.client.send = (async (command: Sent) => {
      if (command.type === "list_sessions") {
        return {
          type: "response",
          id: "1",
          success: true,
          sessions: [row("s1")],
        };
      }
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return { type: "response", id: "2", success: true };
    }) as typeof target.client.send;

    const archiving = target.setArchived("s1", true);
    await target.listSessions();

    expect(target.isArchived("s1")).toBe(true);
    answer?.();
    await archiving;
  });

  test("the archived listing is asked for by scope", async () => {
    const target = store();
    const sent = wire(target);

    await target.listSessions();
    await target.listSessions({ cwd: "/repo" });
    await target.listSessions({ archived: true });
    await target.listSessions({ perProject: 10 });

    expect(sent).toEqual([
      { type: "list_sessions" },
      { type: "list_sessions", cwd: "/repo" },
      { type: "list_sessions", archived: true },
      { type: "list_sessions", perProject: 10 },
    ]);
  });
});

describe("search", () => {
  const hit: SearchHitView = {
    sessionId: "s1",
    cwd: "/repo",
    title: "session-lease: refuse input mid-turn",
    titleRanges: [[8, 13]],
    settledAt: 5,
    snippets: [],
    total: 1,
  };

  type Sent = Record<string, unknown> & { readonly type: string };

  function wire(
    target: SessionStore,
    answer: Omit<ResponseEvent, "type" | "id">
  ): readonly Sent[] {
    const sent: Sent[] = [];
    target.client.send = (async (command: Sent) => {
      sent.push(command);
      return { type: "response" as const, id: "1", ...answer };
    }) as typeof target.client.send;
    return sent;
  }

  test("the query goes out with the scope it was given, and nothing else", async () => {
    const target = store();
    const sent = wire(target, { success: true, hits: [hit], scanned: 214 });

    const answer = await target.searchSessions("lease");
    await target.searchSessions("lease", {
      cwd: "/repo",
      archived: false,
      limit: 5,
    });

    expect(answer.hits).toEqual([hit]);
    expect(sent).toEqual([
      { type: "search_sessions", query: "lease" },
      {
        type: "search_sessions",
        query: "lease",
        cwd: "/repo",
        archived: false,
        limit: 5,
      },
    ]);
  });

  test("the warm call is the empty query, answering the scope it built over", async () => {
    const target = store();
    const sent = wire(target, { success: true, hits: [], scanned: 214 });

    const warm = await target.searchSessions("");

    expect(warm.hits).toEqual([]);
    expect(warm.scanned).toBe(214);
    expect(sent).toEqual([{ type: "search_sessions", query: "" }]);
  });

  test("a search nothing carried raises rather than answering a scope of nothing", async () => {
    const target = store();
    target.client.send = (async () => {
      throw new Error("the socket went away");
    }) as typeof target.client.send;

    await expect(target.searchSessions("lease")).rejects.toThrow(
      "the socket went away"
    );
  });

  test("a search the server refuses raises what it refused with", async () => {
    const target = store();
    wire(target, { success: false, error: "the index could not be read" });

    await expect(target.searchSessions("lease")).rejects.toThrow(
      "the index could not be read"
    );
  });

  test("a listing keeps its swallow: rows nobody sent are an empty page", async () => {
    const target = store();
    target.client.send = (async () => {
      throw new Error("the socket went away");
    }) as typeof target.client.send;

    expect(await target.listSessions()).toEqual({ sessions: [], projects: [] });
  });
});

describe("stored files", () => {
  const view: ToolView = {
    title: [{ kind: "file", path: "/tmp/revenue.png" }],
    summary: [
      {
        kind: "attachment",
        name: "revenue.png",
        url: "/attachment/s1/revenue-1.png",
        isImage: true,
      },
    ],
  };
  const url = "http://127.0.0.1:1/attachment/s1/revenue-1.png";

  test("a delivered file is fetchable by the time a painter sees it", () => {
    const target = store();
    feed(target, attached("s1"), {
      seq: 1,
      type: "tool_result",
      callId: "c1",
      name: "send_file",
      isError: false,
      view,
    });

    const block = toolRow(target, "c1")?.view.summary?.[0];
    expect(block).toEqual({
      kind: "attachment",
      name: "revenue.png",
      url,
      isImage: true,
    });
  });

  test("so is one carried on a message's own tool calls", () => {
    const target = store();
    feed(target, attached("s1"), {
      seq: 2,
      type: "message",
      messageId: "m1",
      role: "assistant",
      text: "there it is",
      timestamp: 1,
      toolCalls: [{ callId: "c1", name: "send_file", view }],
    });

    const durable = target.state.durable.at(-1);
    const carried =
      durable?.type === "message" ? durable.toolCalls?.[0]?.view : undefined;
    expect(carried?.summary?.[0]).toMatchObject({ url });
  });

  test("so is one nested in a body section", () => {
    const target = store();
    feed(target, attached("s1"), {
      seq: 3,
      type: "tool_result",
      callId: "c2",
      name: "send_file",
      isError: false,
      view: {
        title: [{ kind: "file", path: "docs/revenue.png" }],
        body: [
          {
            kind: "section",
            label: "revenue",
            content: [
              {
                kind: "attachment",
                name: "revenue.png",
                url: "/attachment/s1/revenue-1.png",
                isImage: true,
              },
            ],
          },
        ],
      },
    });

    const section = toolRow(target, "c2")?.view.body?.[0];
    expect(section?.kind === "section" && section.content[0]).toMatchObject({
      kind: "attachment",
      url,
    });
  });
});

describe("drafts", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    localStorage.clear();
  });

  function held(sessionId: string, drafts: Record<string, string> = {}): void {
    localStorage.setItem(
      "pim.unwritten",
      JSON.stringify({ sessionId, cwd: "/repo", sent: false })
    );
    localStorage.setItem("pim.drafts", JSON.stringify(drafts));
  }

  test("one message per session, kept where it was typed", async () => {
    const target = store();
    feed(target, attached("s1"));
    target.setDraftText("half a thought");
    feed(target, attached("s2"));

    expect(target.draftText("s2")).toBe("");
    target.setDraftText("another one");
    flush();
    expect(target.draftText("s1")).toBe("half a thought");
    expect(target.draftText("s2")).toBe("another one");

    await Promise.resolve();
    expect(store().draftText("s1")).toBe("half a thought");
  });

  test("an emptied box leaves nothing behind", async () => {
    const target = store();
    feed(target, attached("s1"));
    target.setDraftText("typed");
    target.setDraftText("");
    flush();

    expect(target.state.drafts).toEqual({});
    await Promise.resolve();
    expect(localStorage.getItem("pim.drafts")).toBe("{}");
  });

  test("a new chat is a row only once there is something in it", () => {
    held("d1");
    const target = store();
    feed(target, attached("d1"));

    expect(target.unwrittenSummary()).toBeUndefined();

    target.setDraftText("rework the sidebar");
    flush();
    expect(target.unwrittenSummary()).toEqual({
      sessionId: "d1",
      cwd: "/repo",
    });
    expect(target.localTitle("d1")).toBe("rework the sidebar");

    target.setDraftText("");
    flush();
    expect(target.unwrittenSummary()).toBeUndefined();
  });

  test("a sent message keeps the row the listing still cannot draw", async () => {
    held("d1");
    const target = store();
    target.client.send = async () => ({
      type: "response",
      id: "1",
      success: true,
    });
    feed(target, attached("d1"));
    target.setDraftText("say hello");
    flush();

    await target.prompt("say hello");
    flush();

    expect(target.draftText("d1")).toBe("");
    expect(target.unwrittenSummary()).toEqual({
      sessionId: "d1",
      cwd: "/repo",
    });
    expect(target.localTitle("d1")).toBe("say hello");
  });

  test("the opening message outranks anything typed after it", async () => {
    held("d1");
    const target = store();
    target.client.send = async () => ({
      type: "response",
      id: "1",
      success: true,
    });
    feed(target, attached("d1"));

    await target.prompt("say hello");
    flush();
    target.setDraftText("and then say goodbye");
    flush();

    expect(target.localTitle("d1")).toBe("say hello");
  });

  test("a partial replay neither supplies an opener nor lets the next prompt become one", async () => {
    held("s1");
    const target = store();
    target.client.send = async ({ type }) =>
      type === "history"
        ? historyPage(0, historyMessage(12, "actual opening"))
        : { type: "response", id: "prompt", success: true };
    feed(target, attached("s1", 20, 12));
    expect(target.state.unwritten).toBeUndefined();

    await target.prompt("follow-up");
    flush();
    expect(target.state.openings).toEqual({});
    expect(target.localTitle("s1")).toBeUndefined();

    feed(target, historyMessage(20, "a recent prompt"));
    expect(target.localTitle("s1")).toBeUndefined();
    await target.loadOlder();
    flush();
    expect(target.localTitle("s1")).toBe("actual opening");
  });

  test("the name survives leaving the session it belongs to", async () => {
    held("d1");
    const target = store();
    target.client.send = async () => ({
      type: "response",
      id: "1",
      success: true,
    });
    feed(target, attached("d1"));

    await target.prompt("say hello");
    flush();
    feed(target, attached("d2"));

    expect(target.localTitle("d1")).toBe("say hello");
  });

  test("the remembered name is dropped once the listing carries it", async () => {
    held("d1");
    const target = store();
    target.client.send = async () => ({
      type: "response",
      id: "1",
      success: true,
      sessions: [
        {
          sessionId: "d1",
          cwd: "/repo",
          createdAt: 0,
          settledAt: 5,
          title: "say hello",
        },
      ],
    });
    feed(target, attached("d1"));
    await target.prompt("say hello");
    flush();

    await target.listSessions();
    flush();

    expect(target.state.openings).toEqual({});
  });

  test("the row stops being drawn once the directory can answer for it", async () => {
    held("d1", { d1: "typed" });
    const target = store();
    target.client.send = async () => ({
      type: "response",
      id: "1",
      success: true,
      sessions: [{ sessionId: "d1", cwd: "/repo", createdAt: 0, settledAt: 5 }],
    });

    await target.listSessions();
    flush();

    expect(target.unwrittenSummary()).toBeUndefined();
    await Promise.resolve();
    expect(localStorage.getItem("pim.unwritten")).toBeNull();
    expect(target.draftText("d1")).toBe("typed");
  });

  test("a session the gateway has forgotten is replaced, message and all", async () => {
    held("gone", { gone: "still typed" });
    const target = store();
    target.client.connect = async () => ({
      type: "response",
      id: "1",
      success: false,
      error: "unknown session: gone",
    });
    target.client.attachTo = async () => {
      target.ingest(attached("fresh"));
      return { type: "response", id: "2", success: true };
    };

    await target.connect();
    flush();

    expect(target.state.sessionId).toBe("fresh");
    expect(target.draftText("gone")).toBe("");
    expect(target.draftText("fresh")).toBe("still typed");
    expect(target.unwrittenSummary()).toEqual({
      sessionId: "fresh",
      cwd: "/repo",
    });
    expect(target.localTitle("fresh")).toBe("still typed");
  });
});

describe("the thinking cycle", () => {
  function levelled(
    target: SessionStore,
    levels: readonly string[]
  ): readonly string[] {
    const asked: string[] = [];
    target.client.send = (async (command: {
      readonly type: string;
      readonly value?: string;
    }) => {
      if (command.type === "set_thinking" && command.value !== undefined) {
        asked.push(command.value);
      }
      return {
        type: "response",
        id: "1",
        success: true,
        models: [],
        thinkingLevels: levels,
      };
    }) as typeof target.client.send;
    return asked;
  }

  function thinkingAt(target: SessionStore, level: string): void {
    feed(target, {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: level,
      cost: 0,
      status: "idle",
    });
  }

  test("steps up the catalogue's order and wraps at the end", async () => {
    const target = store();
    const asked = levelled(target, ["off", "medium", "high"]);
    feed(target, attached("s1"));

    thinkingAt(target, "medium");
    await target.cycleThinking();
    thinkingAt(target, "high");
    await target.cycleThinking();

    expect(asked).toEqual(["high", "off"]);
  });

  test("a level the catalogue does not list starts at the top", async () => {
    const target = store();
    const asked = levelled(target, ["off", "medium"]);
    feed(target, attached("s1"));
    thinkingAt(target, "ultra");

    await target.cycleThinking();
    expect(asked).toEqual(["off"]);
  });

  test("a model with nothing to choose between is left alone", async () => {
    const target = store();
    const asked = levelled(target, []);
    feed(target, attached("s1"));

    await target.cycleThinking();
    expect(asked).toEqual([]);
  });
});

describe("the turn lease", () => {
  function state(
    extra: Partial<Extract<ServerEvent, { type: "session_state" }>> = {}
  ): ServerEvent {
    return {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "off",
      cost: 0,
      status: "idle",
      ...extra,
    };
  }

  function sent(target: SessionStore): readonly string[] {
    const types: string[] = [];
    target.client.send = (async (command: { readonly type: string }) => {
      types.push(command.type);
      return { type: "response", id: "1", success: true };
    }) as typeof target.client.send;
    return types;
  }

  test("names the surface that has it, and says nothing once it is free", () => {
    const target = store();
    feed(target, attached("s1"));
    expect(target.heldNotice()).toBeUndefined();

    feed(
      target,
      state({ writable: false, heldBy: { frontend: "tui", pid: 42 } })
    );
    expect(target.heldNotice()).toBe(
      "Running in the terminal — you can continue when this turn ends."
    );

    feed(
      target,
      state({ writable: false, heldBy: { frontend: "daemon", pid: 43 } })
    );
    expect(target.heldNotice()).toContain("in another window");

    feed(target, state());
    expect(target.heldNotice()).toBeUndefined();
  });

  test("refuses every intent that would write, and takes them back on release", async () => {
    const target = store();
    const types = sent(target);
    feed(
      target,
      attached("s1"),
      state({ writable: false, heldBy: { frontend: "tui", pid: 42 } })
    );

    await target.prompt("carry on without me");
    await target.setModel("opus");
    await target.setThinking("high");
    await target.cancel();
    await target.dequeue();
    flush();

    expect(types).toEqual([]);
    expect(target.state.optimistic).toEqual([]);

    feed(target, state());
    await target.prompt("carry on without me");
    flush();

    expect(types).toEqual(["user_message"]);
    expect(
      rows(target).map((row) => row.kind === "message" && row.text)
    ).toEqual(["carry on without me"]);
  });

  test("a fresh attach starts writable", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      state({ writable: false, heldBy: { frontend: "tui", pid: 42 } })
    );
    expect(target.state.writable).toBe(false);

    feed(target, attached("s2"));
    expect(target.state.writable).toBe(true);
    expect(target.state.heldBy).toBeUndefined();
  });
});

describe("attention", () => {
  function looking(visible: boolean, focused: boolean): void {
    Object.defineProperty(document, "visibilityState", {
      value: visible ? "visible" : "hidden",
      configurable: true,
    });
    Object.defineProperty(document, "hasFocus", {
      value: () => focused,
      configurable: true,
    });
  }

  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(document, "hasFocus");
  });

  test("a tab that is already hidden says so before it attaches", () => {
    looking(false, true);
    const target = store();

    expect(target.client.attentive).toBe(false);
    target.dispose();
  });

  test("losing and regaining the reader is declared, until the store is gone", () => {
    const target = store();
    expect(target.client.attentive).toBe(true);

    looking(true, false);
    window.dispatchEvent(new Event("blur"));
    expect(target.client.attentive).toBe(false);

    looking(true, true);
    window.dispatchEvent(new Event("focus"));
    expect(target.client.attentive).toBe(true);

    looking(false, true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(target.client.attentive).toBe(false);

    target.dispose();
    looking(true, true);
    window.dispatchEvent(new Event("focus"));
    expect(target.client.attentive).toBe(false);
  });
});

describe("extension commands", () => {
  type Sent = Record<string, unknown> & { readonly type: string };

  function wire(target: SessionStore): readonly Sent[] {
    const sent: Sent[] = [];
    target.client.send = (async (command: Sent) => {
      sent.push(command);
      return {
        type: "response",
        id: "1",
        success: true,
        ...(typeof command.text === "string" && command.text.startsWith("/")
          ? { dispatched: true }
          : {}),
      };
    }) as typeof target.client.send;
    return sent;
  }

  function gate(target: SessionStore): {
    readonly answer: (index: number, response?: Partial<ResponseEvent>) => void;
  } {
    const waiting: ((response: ResponseEvent) => void)[] = [];
    target.client.send = (() =>
      new Promise<ResponseEvent>((resolve) => {
        waiting.push(resolve);
      })) as typeof target.client.send;
    return {
      answer: (index, response) => {
        waiting[index]?.({
          type: "response",
          id: `${index}`,
          success: true,
          ...response,
        });
      },
    };
  }

  function streaming(): ServerEvent {
    return {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "off",
      cost: 0,
      status: "streaming",
    };
  }

  function notice(id: string, text: string, command?: string): ServerEvent {
    return {
      type: "ui_notice",
      id,
      severity: "info",
      text,
      ...(command === undefined ? {} : { command }),
    };
  }

  function ask(requestId: string, title: string): ServerEvent {
    return { type: "ui_request", requestId, method: "confirm", title };
  }

  test("a dispatched message leaves no row, and no opening to name the session by", async () => {
    const target = store();
    wire(target);
    feed(target, attached("s1"));

    await target.prompt("/claude-quota");
    flush();

    expect(target.state.optimistic).toEqual([]);
    expect(rows(target)).toEqual([]);
    expect(target.state.openings).toEqual({});
  });

  // Regression: the next message used to reconcile against the dispatched
  // command's row.
  test("the next real message reconciles against itself", async () => {
    const target = store();
    wire(target);
    feed(target, attached("s1"));

    await target.prompt("/claude-quota");
    await target.prompt("what is the quota");
    flush();

    expect(
      rows(target).map((row) => row.kind === "message" && row.text)
    ).toEqual(["what is the quota"]);

    feed(target, {
      seq: 2,
      type: "message",
      messageId: "m1",
      role: "user",
      text: "what is the quota",
      timestamp: 0,
    });

    expect(target.state.optimistic).toEqual([]);
    expect(rows(target).map((row) => row.id)).toEqual(["m1"]);
  });

  test("a command typed into a running turn leaves the queued message whole", async () => {
    const target = store();
    wire(target);
    feed(target, attached("s1"), streaming());

    await target.prompt("use the other file");
    await target.prompt("/claude-quota");
    flush();

    expect(target.state.optimistic).toHaveLength(1);
    expect(
      rows(target).map((row) => row.kind === "message" && row.text)
    ).toEqual(["use the other file"]);
  });

  test("a dispatch takes back its own words, not the message queued into them", async () => {
    const target = store();
    const { answer } = gate(target);
    feed(target, attached("s1"), streaming());

    const dispatched = target.prompt("/claude-quota");
    const queued = target.prompt("use the other file");
    answer(0, { dispatched: true });
    await dispatched;
    flush();

    expect(
      target.state.optimistic.map((row) => [row.text, row.queued === true])
    ).toEqual([["use the other file", true]]);

    answer(1, { success: false, error: "the server refused the message" });
    expect(await queued).toBe(false);
    flush();

    expect(target.state.optimistic).toEqual([]);
  });

  test("and the same two answered the other way round leave the same nothing", async () => {
    const target = store();
    const { answer } = gate(target);
    feed(target, attached("s1"), streaming());

    const dispatched = target.prompt("/claude-quota");
    const queued = target.prompt("use the other file");
    answer(1, { success: false, error: "the server refused the message" });
    expect(await queued).toBe(false);
    answer(0, { dispatched: true });
    await dispatched;
    flush();

    expect(target.state.optimistic).toEqual([]);
  });

  // Drawn before the answer, a dispatched command's row flashed and vanished.
  test("a slash message waits for the answer before it draws a row", async () => {
    const target = store();
    const { answer } = gate(target);
    feed(target, attached("s1"));

    const command = target.prompt("/handoff");
    const skill = target.prompt("/skill:review the diff");
    flush();
    expect(rows(target)).toEqual([]);

    answer(0, { dispatched: true });
    answer(1);
    await Promise.all([command, skill]);
    flush();

    expect(
      rows(target).map((row) => row.kind === "message" && row.text)
    ).toEqual(["/skill:review the diff"]);
  });

  test("what one dispatch says stacks for the modal; the rest are toasts", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      notice("n1", "## Claude Quotas", "/claude-quota"),
      notice("n2", "Cache enabled.", "/claude-quota"),
      notice("n3", "The cache finished warming.")
    );

    expect(
      target.state.notices.map((held) => [held.text, held.command])
    ).toEqual([
      ["## Claude Quotas", "/claude-quota"],
      ["Cache enabled.", "/claude-quota"],
    ]);
    expect(target.state.toasts.map((held) => held.id)).toEqual(["n3"]);

    target.dismissToast("n3");
    target.closeCommand();
    flush();

    expect(target.state.toasts).toEqual([]);
    expect(target.state.notices).toEqual([]);
  });

  test("a dialog is answered once, and the answer names the request", () => {
    const target = store();
    const sent = wire(target);
    feed(target, attached("s1"), ask("r1", "Drop the table?"));

    expect(target.state.requests.map((held) => held.requestId)).toEqual(["r1"]);

    target.answerRequest("r1", { confirmed: true });
    target.answerRequest("r1", { confirmed: false });
    flush();

    expect(sent).toEqual([
      {
        type: "ui_response",
        sessionId: "s1",
        requestId: "r1",
        confirmed: true,
      },
    ]);
    expect(target.state.requests).toEqual([]);
  });

  test("a second question waits behind the first, and each is answered by name", () => {
    const target = store();
    const sent = wire(target);
    feed(
      target,
      attached("s1"),
      ask("r1", "Drop the table?"),
      ask("r2", "Sign out everywhere?")
    );

    expect(target.state.requests.map((held) => held.requestId)).toEqual([
      "r1",
      "r2",
    ]);

    target.answerRequest("r2", { confirmed: true });
    flush();

    expect(target.state.requests.map((held) => held.requestId)).toEqual(["r1"]);
    expect(sent.map((command) => command.requestId)).toEqual(["r2"]);
  });

  test("a dialog settled out from under the modal takes its control with it", () => {
    const target = store();
    const sent = wire(target);
    feed(target, attached("s1"), {
      type: "ui_request",
      requestId: "r1",
      method: "input",
      title: "Paste the code",
    });

    feed(target, { type: "ui_request_done", requestId: "r1" });

    expect(target.state.requests).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("dismissal is cancellation, and only while something is pending", () => {
    const target = store();
    const sent = wire(target);
    feed(target, attached("s1"), notice("n1", "Signing in…", "/login"), {
      type: "ui_request",
      requestId: "r1",
      method: "input",
      title: "Paste the code",
    });

    target.closeCommand();
    flush();

    expect(sent).toEqual([
      {
        type: "ui_response",
        sessionId: "s1",
        requestId: "r1",
        cancelled: true,
      },
    ]);
    expect(target.state.notices).toEqual([]);

    target.closeCommand();
    expect(sent).toHaveLength(1);
  });

  test("closing cancels every question it was holding", () => {
    const target = store();
    const sent = wire(target);
    feed(
      target,
      attached("s1"),
      ask("r1", "Drop the table?"),
      ask("r2", "Sign out everywhere?")
    );

    target.closeCommand();
    flush();

    expect(sent).toEqual([
      {
        type: "ui_response",
        sessionId: "s1",
        requestId: "r1",
        cancelled: true,
      },
      {
        type: "ui_response",
        sessionId: "s1",
        requestId: "r2",
        cancelled: true,
      },
    ]);
    expect(target.state.requests).toEqual([]);
  });

  test("another session's words do not follow the reader into this one", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      notice("n1", "## Claude Quotas", "/claude-quota"),
      ask("r1", "Drop the table?")
    );

    feed(target, attached("s2"));

    expect(target.state.notices).toEqual([]);
    expect(target.state.requests).toEqual([]);
  });

  test("nor does a question the server settled while the socket was down", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      notice("n1", "Signing in…", "/login"),
      ask("r1", "Drop the table?")
    );

    feed(target, attached("s1"));

    expect(target.state.notices).toEqual([]);
    expect(target.state.requests).toEqual([]);
  });
});

describe("the server's queue", () => {
  function state(
    extra: Partial<Extract<ServerEvent, { type: "session_state" }>> = {}
  ): ServerEvent {
    return {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "off",
      cost: 0,
      status: "tool",
      ...extra,
    };
  }

  function accept(target: SessionStore): void {
    target.client.send = (async () => ({
      type: "response",
      id: "1",
      success: true,
    })) as typeof target.client.send;
  }

  function trailing(target: SessionStore) {
    return target.trailing().map((row) => [row.text, row.queued === true]);
  }

  test("a reopened page shows the message still queued behind the turn", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      { type: "text_delta", messageId: "live-1", delta: "working on it" },
      state({ queued: { text: "use the other file" } })
    );

    expect(
      rows(target).map((row) => (row.kind === "message" ? row.text : row.kind))
    ).toEqual(["working on it", "use the other file"]);

    feed(
      target,
      state({ queued: undefined }),
      {
        seq: 1,
        type: "message",
        messageId: "u1",
        role: "user",
        text: "use the other file",
        timestamp: 0,
      },
      state({ status: "idle" })
    );

    expect(target.trailing()).toEqual([]);
  });

  test("carries the queued attachments", () => {
    const target = store();
    const attachments = [
      { name: "tide.png", url: "/attachment/s1/tide.png", isImage: true },
    ];
    feed(
      target,
      attached("s1"),
      state({ queued: { text: "and this", attachments } })
    );

    expect(target.trailing()[0]?.attachments).toEqual(attachments);
  });

  test("a send from here is not doubled by the server's echo of it", async () => {
    const target = store();
    accept(target);
    feed(target, attached("s1"), state());

    await target.prompt("use the other file");
    feed(target, state({ queued: { text: "use the other file" } }));

    expect(trailing(target)).toEqual([["use the other file", true]]);
  });

  test("goes once the queue is taken back elsewhere", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      state({ queued: { text: "use the other file" } }),
      state()
    );

    expect(target.trailing()).toEqual([]);
  });

  test("a send joined onto it survives the queue emptying while the server merges", async () => {
    const target = store();
    accept(target);
    feed(
      target,
      attached("s1"),
      state({ queued: { text: "use the other file" } })
    );

    await target.prompt("and mention the tide");
    feed(target, state());

    expect(trailing(target)).toEqual([
      ["use the other file\n\nand mention the tide", true],
    ]);
  });
});

describe("background subagents", () => {
  function state(
    extra: Partial<Extract<ServerEvent, { type: "session_state" }>> = {}
  ): ServerEvent {
    return {
      type: "session_state",
      writable: true,
      cwd: "/repo",
      model: "sonnet",
      thinking: "off",
      cost: 0,
      status: "idle",
      ...extra,
    };
  }

  type Sent = { readonly type: string } & Record<string, unknown>;

  function sent(
    target: SessionStore,
    answer: (command: Sent) => Partial<ResponseEvent> = () => ({})
  ): readonly Sent[] {
    const seen: Sent[] = [];
    target.client.send = (async (command: Sent) => {
      seen.push(command);
      return { type: "response", id: "1", success: true, ...answer(command) };
    }) as typeof target.client.send;
    return seen;
  }

  function ids(target: SessionStore): readonly string[] {
    return target.state.jobs.map((one) => one.id);
  }

  function spawned(seq: number, callId: string): readonly ServerEvent[] {
    const view = spawnView(callId, `task ${callId}`);
    return [
      {
        seq,
        type: "message",
        messageId: `m${seq}`,
        role: "assistant",
        text: "",
        timestamp: 0,
        toolCalls: [
          { callId, name: "subagent", view, child: { jobId: callId } },
        ],
      },
      {
        seq: seq + 1,
        type: "tool_result",
        callId,
        name: "subagent",
        view,
        isError: false,
        child: { jobId: callId, handle: "j1" },
      },
    ];
  }

  test("each list replaces the last, and a switch leaves the old session's behind", () => {
    const target = store();
    feed(target, attached("s1"), jobs(job("a"), job("b")));
    expect(ids(target)).toEqual(["a", "b"]);

    feed(target, jobs(job("b")));
    expect(ids(target)).toEqual(["b"]);

    // A resume keeps the list on screen until its handshake brings the new one.
    feed(target, attached("s1", 4));
    expect(ids(target)).toEqual(["b"]);
    feed(target, jobs(), state());
    expect(ids(target)).toEqual([]);

    feed(target, jobs(job("c")));
    feed(target, attached("s2"));
    expect(ids(target)).toEqual([]);
  });

  test("stop is offered while a turn or a job runs, and not once both are done", () => {
    const target = store();
    feed(target, attached("s1"), state());
    expect(target.isStoppable()).toBe(false);

    feed(target, jobs(job("a")));
    expect(target.isBusy()).toBe(false);
    expect(target.isStoppable()).toBe(true);

    feed(target, state({ status: "streaming" }), jobs());
    expect(target.isStoppable()).toBe(true);

    feed(target, state());
    expect(target.isStoppable()).toBe(false);
  });

  test("a message sent while only jobs run starts a turn instead of queueing", async () => {
    const target = store();
    const commands = sent(target);
    feed(target, attached("s1"), state(), jobs(job("a")));

    await target.prompt("what are they doing?");
    flush();
    expect(commands.map((command) => command.type)).toEqual(["user_message"]);
    expect(target.trailing().map((row) => row.queued === true)).toEqual([
      false,
    ]);

    feed(target, state({ status: "streaming" }));
    await target.prompt("and then?");
    flush();
    expect(target.trailing().map((row) => row.queued === true)).toEqual([
      false,
      true,
    ]);
  });

  test("an idle cancel stops the jobs, and their results land with nothing left to stop", async () => {
    const target = store();
    const commands = sent(target, (command) => {
      if (command.type === "cancel") {
        // The server empties the list before it answers.
        target.ingest(jobs());
      }
      return { restored: [] };
    });
    feed(
      target,
      attached("s1"),
      ...spawned(1, "a"),
      ...spawned(3, "b"),
      state(),
      jobs(job("a"), job("b"))
    );

    expect(await target.cancel()).toBe("");
    flush();
    expect(commands).toEqual([{ type: "cancel", sessionId: "s1" }]);
    expect(target.isStoppable()).toBe(false);

    feed(target, result(5, "a", "stopped"), result(6, "b", "stopped"));
    expect(target.isStoppable()).toBe(false);
    expect(
      rows(target).flatMap((row) =>
        row.kind === "tool" ? [[row.id, row.child, row.state]] : []
      )
    ).toEqual([
      ["a", "a", undefined],
      ["b", "b", undefined],
      ["entry-5", "a", "stopped"],
      ["entry-6", "b", "stopped"],
    ]);
  });

  test("a result is its own row, keyed by its entry and opening its job's log", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      ...spawned(1, "a"),
      result(3, "a", "done"),
      result(4, "b", "failed"),
      result(5, "c", "interrupted"),
      result(6, "d", "stopped")
    );

    expect(
      rows(target).flatMap((row) =>
        row.kind === "tool"
          ? [[row.id, row.name, row.child, row.isError, row.isPartial]]
          : []
      )
    ).toEqual([
      ["a", "subagent", "a", false, false],
      ["entry-3", "subagent", "a", false, false],
      ["entry-4", "subagent", "b", true, false],
      ["entry-5", "subagent", "c", true, false],
      ["entry-6", "subagent", "d", false, false],
    ]);
  });

  test("a result delivered twice is drawn once", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      result(3, "a", "done"),
      result(3, "a", "done")
    );

    expect(rows(target).map((row) => row.id)).toEqual(["entry-3"]);
  });

  test("a result that lands mid-turn sits where a replay of it would", () => {
    const user: ServerEvent = {
      seq: 1,
      type: "message",
      messageId: "u1",
      role: "user",
      text: "audit it",
      timestamp: 0,
    };
    const [call, settled] = spawned(2, "a") as [ServerEvent, ServerEvent];
    const waiting: ServerEvent = {
      seq: 5,
      type: "message",
      messageId: "m5",
      role: "assistant",
      text: "it is back",
      timestamp: 0,
    };
    const view = spawnView("a", "task a");

    const live = store();
    const frames = painted(
      live,
      [
        attached("s1"),
        user,
        state({ status: "streaming" }),
        { type: "message_start", role: "assistant", messageId: "live-1" },
        {
          type: "tool_call",
          callId: "a",
          name: "subagent",
          messageId: "live-1",
          view,
          child: { jobId: "a" },
        },
        {
          type: "tool_end",
          callId: "a",
          view,
          isError: false,
          child: { jobId: "a", handle: "j1" },
        },
      ],
      [
        call,
        settled,
        { type: "message_retire", messageId: "live-1", replacedBy: "m2" },
      ],
      [
        { type: "message_start", role: "assistant", messageId: "live-2" },
        { type: "text_delta", messageId: "live-2", delta: "it is back" },
        result(4, "a", "done"),
      ],
      [
        waiting,
        { type: "message_retire", messageId: "live-2", replacedBy: "m5" },
        state(),
      ]
    );
    expect(frames).toEqual([
      ["u1", "a"],
      ["u1", "a"],
      ["u1", "a", "entry-4", "live-2"],
      ["u1", "a", "entry-4", "m5"],
    ]);

    const replayed = store();
    feed(
      replayed,
      attached("s1", 5),
      user,
      call,
      settled,
      result(4, "a", "done"),
      waiting,
      state()
    );
    expect(rows(replayed)).toEqual(rows(live));
  });

  test("a row opens the log the server names, and stops when the call fails", () => {
    const target = store();
    const view = spawnView("a", "audit the parser");
    feed(
      target,
      attached("s1"),
      state({ status: "streaming" }),
      { type: "message_start", role: "assistant", messageId: "live-1" },
      {
        type: "tool_call",
        callId: "a",
        name: "subagent",
        messageId: "live-1",
        view,
        child: { jobId: "a" },
      },
      {
        type: "tool_call",
        callId: "b",
        name: "subagent",
        messageId: "live-1",
        view,
        child: { jobId: "b" },
      },
      {
        type: "tool_call",
        callId: "c",
        name: "subagent",
        messageId: "live-1",
        view: statusView("a"),
      }
    );
    const opens = (): readonly unknown[] =>
      ["a", "b", "c"].map((callId) => {
        const row = toolRow(target, callId);
        return [row?.child, row?.handle];
      });
    expect(opens()).toEqual([
      ["a", undefined],
      ["b", undefined],
      [undefined, undefined],
    ]);

    feed(
      target,
      {
        type: "tool_end",
        callId: "a",
        view,
        isError: false,
        child: { jobId: "a", handle: "j1" },
      },
      { type: "tool_end", callId: "b", view, isError: true }
    );
    expect(opens()).toEqual([
      ["a", "j1"],
      [undefined, undefined],
      [undefined, undefined],
    ]);

    feed(target, {
      seq: 1,
      type: "tool_result",
      callId: "b",
      name: "subagent",
      view,
      isError: true,
    });
    expect(toolRow(target, "b")?.child).toBeUndefined();
  });

  test("a result takes its job off the list, even before the next list says so", () => {
    const target = store();
    feed(target, attached("s1"), state(), jobs(job("a"), job("b")));
    expect(target.isRunning("s1")).toBe(true);

    feed(target, result(1, "a", "done"));
    expect(ids(target)).toEqual(["b"]);
    feed(target, result(2, "b", "stopped"));
    expect(ids(target)).toEqual([]);
    expect(target.isStoppable()).toBe(false);
    expect(target.isRunning("s1")).toBe(false);
  });

  test("a context notice is one line of its own that leaves its job running and its result to come", () => {
    const target = store();
    feed(
      target,
      attached("s1"),
      state(),
      ...spawned(1, "a"),
      jobs(job("a")),
      notice(3, "a")
    );

    expect(ids(target)).toEqual(["a"]);
    expect(target.isRunning("s1")).toBe(true);
    expect(rows(target).slice(-1)).toMatchObject([
      { kind: "tool", id: "entry-3", child: "a", handle: "j1" },
    ]);

    feed(target, result(4, "a", "done"));
    expect(
      rows(target).flatMap((row) =>
        row.kind === "tool" ? [[row.id, row.state]] : [[row.id, row.kind]]
      )
    ).toEqual([
      ["a", undefined],
      ["entry-3", undefined],
      ["entry-4", "done"],
    ]);
    expect(ids(target)).toEqual([]);
  });

  test("a session running only jobs counts as running, here and in the sidebar", () => {
    const target = store();
    feed(target, attached("s1"), state(), {
      type: "session_activity",
      sessionId: "s2",
      status: "idle",
      jobs: 2,
    });
    expect(target.runningIds()).toEqual(["s2"]);

    feed(target, jobs(job("a")));
    expect(target.runningIds()).toEqual(["s1", "s2"]);

    feed(
      target,
      { type: "session_activity", sessionId: "s2", status: "idle" },
      jobs()
    );
    expect(target.runningIds()).toEqual([]);
  });

  test("a file in a result's view is fetchable by the time a painter sees it", () => {
    const target = store();
    const event = result(1, "a", "done") as Extract<
      ServerEvent,
      { type: "subagent_result" }
    >;
    feed(target, attached("s1"), {
      ...event,
      view: {
        ...event.view,
        body: [
          {
            kind: "attachment",
            name: "a.png",
            url: "/attachment/s1/a.png",
            isImage: true,
          },
        ],
      },
    });

    expect(toolRow(target, "entry-1")?.view.body?.[0]).toMatchObject({
      url: "http://127.0.0.1:1/attachment/s1/a.png",
    });
  });
});
