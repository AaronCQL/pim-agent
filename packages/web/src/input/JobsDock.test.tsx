import "../test/dom";

import { render } from "@solidjs/web";
import { afterEach, expect, jest, setSystemTime, test } from "bun:test";
import { flush } from "solid-js";

import type { ServerEvent } from "#protocol/ServerEvent";
import { SessionStore } from "../session/SessionStore";
import { mountPoint } from "../test/dom";
import { job, jobs } from "../test/jobs";
import { SubagentModal } from "../transcript/SubagentModal";
import { JobsDock } from "./JobsDock";

type Command = { readonly type: string } & Record<string, unknown>;

afterEach(() => {
  jest.useRealTimers();
  setSystemTime();
});

function attached(): ServerEvent {
  return {
    type: "attached",
    sessionId: "s1",
    cwd: "/repo",
    head: 0,
    start: 0,
    pimVersion: "1.2.3",
    piVersion: "0.9.0",
  };
}

function connected(): { store: SessionStore; sent: Command[] } {
  const store = new SessionStore({
    url: "ws://127.0.0.1:1",
    pickerDebounceMs: 0,
  });
  const sent: Command[] = [];
  store.client.send = (async (command: Command) => {
    sent.push(command);
    return { type: "response", id: "1", success: true };
  }) as typeof store.client.send;
  store.ingest(attached());
  return { store, sent };
}

function feed(store: SessionStore, ...events: readonly ServerEvent[]): void {
  for (const event of events) {
    store.ingest(event);
  }
  flush();
}

function paint(store: SessionStore): HTMLElement {
  const host = mountPoint();
  render(() => <JobsDock store={store} />, host);
  flush();
  return host;
}

function dock(host: HTMLElement): HTMLElement | null {
  return host.querySelector("section[aria-label='Background jobs']");
}

function rows(host: HTMLElement): readonly HTMLButtonElement[] {
  return [
    ...host.querySelectorAll<HTMLButtonElement>("li > button[aria-haspopup]"),
  ];
}

function summary(host: HTMLElement): HTMLButtonElement | null {
  return host.querySelector("button[aria-expanded]");
}

test("nothing is docked, and no clock ticks, while no job runs", () => {
  jest.useFakeTimers();
  const { store } = connected();
  const host = paint(store);

  expect(dock(host)).toBeNull();
  expect(jest.getTimerCount()).toBe(0);

  feed(store, jobs(job("a")));
  expect(dock(host)).not.toBeNull();
  expect(jest.getTimerCount()).toBe(1);

  feed(store, jobs());
  expect(dock(host)).toBeNull();
  expect(jest.getTimerCount()).toBe(0);
});

test("a row reads the job's handle, its turns, cost and context, and how long it has run, on one line", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(65_000));
  const { store } = connected();
  feed(
    store,
    jobs(
      job("a", {
        startedAt: 2_000,
        turns: 4,
        cost: 0.123,
        contextTokens: 50_000,
        contextWindow: 1_000_000,
      }),
      job("b", { handle: "j2", startedAt: 60_000 })
    )
  );
  const host = paint(store);

  expect(rows(host).map((row) => row.textContent)).toEqual([
    "j1:4 turns ⬝ $0.12 ⬝ 5.0%/1.0M1m 3s",
    "j2:1 turn ⬝ $0.005s",
  ]);
  expect(rows(host)[0]!.hasAttribute("title")).toBe(false);
});

test("long activity truncates without taking the context or age with it", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(65_000));
  const { store } = connected();
  const label = `running ${"long-tool-name".repeat(30)}`;
  const live = job("a", {
    activity: { label, since: 60_000 },
    contextTokens: 410_000,
  });
  feed(store, jobs(live));
  const host = paint(store);
  const row = rows(host)[0]!;
  const stats = `${label} for 5s ⬝ 1 turn ⬝ $0.00`;
  expect(row.textContent).toBe(`j1:${stats}1m 5s`);

  feed(store, jobs({ ...live, contextWindow: 1_000_000 }));
  expect(row.querySelector(".truncate")?.textContent).toBe(stats);
  expect(row.querySelector(".shrink-0 > .text-amber-400")?.textContent).toBe(
    "41.0%/1.0M"
  );
  expect(row.textContent).toBe(`j1:${stats} ⬝ 41.0%/1.0M1m 5s`);
});

test("a job's context turns amber past 40% and red from 70%", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(5_000));
  const { store } = connected();
  feed(
    store,
    jobs(
      job("a", { contextTokens: 400_000, contextWindow: 1_000_000 }),
      job("b", {
        handle: "j2",
        contextTokens: 410_000,
        contextWindow: 1_000_000,
      }),
      job("c", {
        handle: "j3",
        contextTokens: 700_000,
        contextWindow: 1_000_000,
      })
    )
  );
  const host = paint(store);
  const context = (row: Element) =>
    [...row.querySelectorAll("span")].findLast((span) =>
      span.textContent.endsWith("/1.0M")
    )?.className;

  expect(rows(host).map(context)).toEqual([
    "",
    "text-amber-400",
    "text-rose-400",
  ]);
  expect(host.textContent).not.toContain("⚠");
});

test("job and activity times follow the clock, not the next list", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(10_000));
  const { store } = connected();
  feed(
    store,
    jobs(
      job("a", {
        startedAt: 1_000,
        activity: { label: "running bash", since: 8_000 },
      })
    )
  );
  const host = paint(store);
  const elapsed = (): string | null =>
    rows(host)[0]!.querySelector(".tabular-nums")!.textContent;
  expect(elapsed()).toBe("9s");
  expect(rows(host)[0]!.textContent).toContain("running bash for 2s");

  jest.advanceTimersByTime(61_000);
  flush();
  expect(elapsed()).toBe("1m 10s");
  expect(rows(host)[0]!.textContent).toContain("running bash for 1m 3s");
});

test("a server clock ahead of this one reads zero, not a negative time", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(1_000));
  const { store } = connected();
  feed(store, jobs(job("a", { startedAt: 4_000 })));
  const host = paint(store);

  expect(rows(host)[0]!.querySelector(".tabular-nums")!.textContent).toBe("0s");
});

test("a pre-T13 jobs frame opens a live subagent watch", async () => {
  const { store, sent } = connected();
  feed(store, {
    type: "jobs",
    jobs: [
      job("call_a"),
      {
        id: "call_b",
        handle: "j2",
        title: "legacy task",
        startedAt: Date.now(),
        turns: 1,
        cost: 0,
      },
    ],
  });
  const host = mountPoint();
  render(
    () => (
      <>
        <JobsDock store={store} />
        <SubagentModal store={store} />
      </>
    ),
    host
  );
  flush();

  rows(host)[1]!.click();
  await Promise.resolve();
  flush();

  expect(store.state.subagent?.callId).toBe("call_b");
  const header = host.querySelector("dialog[aria-label='Subagent'] header");
  expect(header?.querySelector("[aria-label='Running']")).not.toBeNull();
  expect(header?.textContent).toContain("j2");
  expect(sent).toEqual([
    {
      type: "watch_subagent",
      id: store.state.subagent?.watchId,
      sessionId: "s1",
      callId: "call_b",
      fromSeq: 0,
    },
  ]);
});

test("more than three jobs fold behind one line that opens onto them all", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(30_000));
  const { store } = connected();
  feed(
    store,
    jobs(
      job("a"),
      job("b", { startedAt: 20_000 }),
      job("c", { startedAt: 25_000 })
    )
  );
  const host = paint(store);
  expect(summary(host)).toBeNull();
  expect(rows(host)).toHaveLength(3);

  feed(
    store,
    jobs(
      job("a"),
      job("b", { startedAt: 20_000 }),
      job("c", { startedAt: 25_000 }),
      job("d", { startedAt: 29_000 })
    )
  );
  expect(rows(host)).toHaveLength(0);
  expect(summary(host)!.textContent).toBe("4 jobs running30s");
  expect(summary(host)!.getAttribute("aria-expanded")).toBe("false");

  summary(host)!.click();
  flush();
  expect(summary(host)!.getAttribute("aria-expanded")).toBe("true");
  expect(rows(host)).toHaveLength(4);

  summary(host)!.click();
  flush();
  expect(rows(host)).toHaveLength(0);

  feed(store, jobs(job("d")));
  expect(summary(host)).toBeNull();
  expect(rows(host)).toHaveLength(1);
});

test("a subagent's question is visible even when jobs are folded", () => {
  const { store } = connected();
  const question = job("a", { waitingForReply: true });
  feed(store, jobs(question, job("b"), job("c"), job("d")));
  const host = paint(store);
  expect(summary(host)?.textContent).toContain("1 waiting for reply");
  feed(store, jobs(question));
  expect(rows(host)[0]?.textContent).toContain("waiting for reply");
  feed(store, jobs(job("a")));
  expect(host.textContent).not.toContain("waiting for reply");
});

test("switching session takes the other session's jobs off the dock", () => {
  const { store } = connected();
  feed(store, jobs(job("a")));
  const host = paint(store);
  expect(rows(host)).toHaveLength(1);

  feed(store, { ...attached(), sessionId: "s2" } as ServerEvent);
  expect(dock(host)).toBeNull();
});

test("a bash row shows its command and elapsed time, and opens a watch on its logs", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(3000));
  const { store, sent } = connected();
  const bash = {
    id: "bash-call",
    handle: "B1",
    kind: "bash" as const,
    title: "echo work",
    startedAt: 1000,
  };
  feed(store, jobs(job("a"), bash));
  const host = paint(store);
  const row = rows(host)[1]!;
  expect(row.textContent).toBe("B1:echo work2s");
  row.click();
  flush();
  expect(sent).toEqual([
    {
      type: "watch_bash",
      id: store.state.bash?.watchId,
      sessionId: "s1",
      jobId: "bash-call",
    },
  ]);
  expect(store.state.subagent).toBeUndefined();
  feed(store, {
    type: "bash_result",
    seq: 1,
    messageId: "result",
    jobId: bash.id,
    handle: bash.handle,
    state: "done",
    timestamp: 3000,
    view: { label: "Bash", title: [{ kind: "text", text: "B1 done" }] },
  });
  expect(rows(host)).toHaveLength(1);
  expect(store.state.durable).toHaveLength(1);
});
