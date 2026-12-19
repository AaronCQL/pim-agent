import { describe, expect, test } from "bun:test";

import { JobMessage } from "../../jobs/JobMessage";
import { SubagentNotice } from "./SubagentNotice";
import type { SubagentResultMessage } from "./SubagentResult";

const job = { jobId: "call-1", handle: "j1" };
const notice = SubagentNotice.of(job, "Ready for testing", false);
const next = SubagentNotice.of(job, "Ready for testing", false);

const result = {
  customType: "subagent_result",
  content: "[subagent job j1 done]",
  display: true,
  details: { jobId: "call-1", handle: "j1", state: "done" },
} as unknown as SubagentResultMessage;

const spawn = {
  type: "message",
  message: { role: "toolResult", toolCallId: "call-1" },
};

function session(
  branch: readonly unknown[],
  elsewhere: readonly unknown[] = []
) {
  return {
    getBranch: () => branch as never,
    getEntries: () => [...elsewhere, ...branch] as never,
  };
}

function entry(message: object) {
  return { type: "custom_message", ...message };
}

describe("JobMessage.placement", () => {
  test("a synchronous stop covers the result but not an explicit message", () => {
    const stop = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "subagent",
        details: { action: "stop", result: result.details },
      },
    } as const;
    expect(JobMessage.resultJobIdOf(stop as never)).toBe("call-1");
    expect(JobMessage.placement(session([spawn, stop]), result)).toBe("landed");
    expect(JobMessage.placement(session([spawn, stop]), notice)).toBe("due");
    expect(
      JobMessage.resultJobIdOf({
        ...stop,
        message: { ...stop.message, isError: true },
      } as never)
    ).toBeUndefined();
  });

  test("a message is due until that exact message lands, even after completion", () => {
    const branch = session([spawn, entry(notice), entry(result)]);
    expect(JobMessage.placement(branch, notice)).toBe("landed");
    expect(JobMessage.placement(branch, next)).toBe("due");
  });

  test("a notice on the branch never stands in for the job's result", () => {
    expect(JobMessage.placement(session([spawn, entry(notice)]), result)).toBe(
      "due"
    );
  });

  test("a notice whose spawn is on another branch waits there", () => {
    expect(JobMessage.placement(session([], [spawn]), notice)).toBe(
      "elsewhere"
    );
  });
});

describe("JobMessage.key", () => {
  test("tells a job's notices apart and from its result, and ignores other messages", () => {
    expect(JobMessage.key(notice)).not.toBe(JobMessage.key(next));
    expect(JobMessage.key(result)).toBe("subagent_result:call-1");
    expect(JobMessage.keyOf(notice)).toBe(JobMessage.key(notice));
    expect(JobMessage.keyOf({ customType: "other", details: {} })).toBe(
      undefined
    );
  });
});

describe("SubagentNotice", () => {
  test("shows explicit updates, questions, and old context notices", () => {
    expect(SubagentNotice.detailsOf(notice)).toEqual(notice.details);
    expect(SubagentNotice.line(notice.details)).toBe(
      'Message: "Ready for testing"'
    );
    expect(
      SubagentNotice.line(SubagentNotice.of(job, "Proceed?", true).details)
    ).toBe('Message: "Proceed?"');
    const legacy = {
      ...notice,
      details: { ...job, contextTokens: 402, contextWindow: 1000 },
    };
    expect(SubagentNotice.line(SubagentNotice.detailsOf(legacy)!)).toBe(
      "context at 40%"
    );
    expect(
      SubagentNotice.detailsOf({
        ...legacy,
        details: { ...legacy.details, contextWindow: 0 },
      })
    ).toBeUndefined();
  });

  test("rejects details missing any field its line reads", () => {
    expect(SubagentNotice.detailsOf(notice)).toEqual(notice.details);
    for (const [field, value] of [
      ["handle", undefined],
      ["messageId", undefined],
      ["message", undefined],
      ["waitForReply", 1],
    ] as const) {
      expect(
        SubagentNotice.detailsOf({
          ...notice,
          details: { ...notice.details, [field]: value },
        })
      ).toBeUndefined();
    }
  });
});
