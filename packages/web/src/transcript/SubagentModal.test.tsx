import "../test/dom";

import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { flush } from "solid-js";

import { Shell } from "../App";
import { SessionStore } from "../session/SessionStore";
import { Settings } from "../settings/Settings";
import type { ServerEvent } from "#protocol/ServerEvent";
import { mountPoint } from "../test/dom";
import { fakeIntersection } from "../test/intersection";
import { job, jobs, result, spawnView } from "../test/jobs";
import {
  CHILD_PATCH_LINE,
  GatewayHarness,
  SUBAGENT_ANSWER,
  SUBAGENT_CALL_ID,
  SUBAGENT_PROMPT,
} from "../test/gateway";
import { until } from "#core/shared/fixtures/wait";
import { SubagentModal } from "./SubagentModal";

let harness: GatewayHarness;
let store: SessionStore;

beforeEach(async () => {
  localStorage.clear();
  harness = new GatewayHarness();
  await harness.start();
  store = await connect();
});

afterEach(async () => {
  store.dispose();
  await harness.stop();
});

function connect(sessionId?: string): Promise<SessionStore> {
  const opened = new SessionStore({
    url: harness.url,
    cwd: harness.tmp,
    pickerDebounceMs: 0,
    retryMs: 0,
    ...(sessionId === undefined ? {} : { sessionId }),
  });
  return opened.connect().then(() => opened);
}

function paint(target: SessionStore): HTMLElement {
  const host = mountPoint();
  render(() => <Shell store={target} settings={new Settings()} />, host);
  flush();
  return host;
}

function modal(host: HTMLElement): HTMLDialogElement {
  return host.querySelector<HTMLDialogElement>(
    "dialog[aria-label='Subagent']"
  )!;
}

function opener(host: HTMLElement): HTMLButtonElement | null {
  return (
    [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.startsWith("Subagent")
    ) ?? null
  );
}

function childTexts(): readonly string[] {
  return (store.state.subagent?.durable ?? []).flatMap((event) =>
    event.type === "message" ? [event.text] : []
  );
}

async function delegate(host: HTMLElement): Promise<void> {
  await store.prompt("delegate this");
  await until(() => opener(host) !== null, "the subagent row");
}

async function open(host: HTMLElement): Promise<void> {
  opener(host)!.click();
  await until(
    () => childTexts().includes(SUBAGENT_PROMPT),
    "the child's prompt"
  );
  flush();
}

function settled(): boolean {
  return (
    !store.isBusy() &&
    store.state.durable.some(
      (event) =>
        event.type === "tool_result" && event.callId === SUBAGENT_CALL_ID
    )
  );
}

function grow(seq: number, text: string, start?: number): void {
  store.ingest({
    type: "subagent_events",
    callId: SUBAGENT_CALL_ID,
    watchId: store.state.subagent!.watchId,
    start,
    events: [
      {
        seq,
        type: "message",
        messageId: `child-${seq}`,
        role: "assistant",
        text,
        timestamp: 0,
      },
    ],
  });
  flush();
}

test("a settled child opens onto its whole run, diffs and all", async () => {
  const host = paint(store);
  await delegate(host);
  await until(settled, "the delegated call to settle");

  await open(host);

  const dialog = modal(host);
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain(SUBAGENT_PROMPT);
  expect(dialog.textContent).toContain(SUBAGENT_ANSWER);

  const disclosure = dialog.querySelector("details")!;
  expect(disclosure.textContent).toContain("src/config.ts");
  expect(disclosure.open).toBe(false);
  disclosure.querySelector("summary")!.click();
  flush();
  expect(disclosure.open).toBe(true);
  expect(dialog.textContent).toContain(CHILD_PATCH_LINE);
  // Painted as a diff.
  expect(dialog.innerHTML).toContain("bg-emerald-500/8");

  // Read-only.
  expect(dialog.querySelector("textarea")).toBeNull();
  expect(dialog.querySelector("[aria-label='Send']")).toBeNull();
  expect(dialog.querySelector("[aria-label='Stop']")).toBeNull();
});

test("a running child can be opened, and its rows land under the reader", async () => {
  const host = paint(store);
  const release = harness.holdTurn();
  try {
    await delegate(host);
    await open(host);

    const dialog = modal(host);
    expect(
      dialog.querySelector("header [aria-label='Running']")
    ).not.toBeNull();
    expect(dialog.textContent).toContain(SUBAGENT_PROMPT);
    expect(dialog.textContent).not.toContain(SUBAGENT_ANSWER);

    release();
    await until(
      () => childTexts().includes(SUBAGENT_ANSWER),
      "the child's answer"
    );
    flush();
    expect(dialog.textContent).toContain(CHILD_PATCH_LINE);
    await until(settled, "the delegated call to settle");
    flush();
    expect(dialog.querySelector("header [aria-label='Running']")).toBeNull();
  } finally {
    release();
  }
});

test("closing lets the child go, and reopening reads the same run", async () => {
  const host = paint(store);
  await delegate(host);
  await until(settled, "the delegated call to settle");
  await open(host);
  const before = childTexts();

  const sent = spyOn(store.client, "send");
  modal(host).querySelector<HTMLButtonElement>("[aria-label='Close']")!.click();
  flush();
  expect(modal(host).open).toBe(false);
  expect(store.state.subagent).toBeUndefined();
  expect(sent.mock.calls.map(([command]) => command.type)).toContain(
    "unwatch_subagent"
  );
  sent.mockRestore();

  await open(host);

  expect(modal(host).open).toBe(true);
  expect(childTexts()).toEqual(before);
  expect(modal(host).textContent).toContain(SUBAGENT_ANSWER);
});

test("leaving the session closes the modal over its child", async () => {
  const host = paint(store);
  await delegate(host);
  await until(settled, "the delegated call to settle");
  await open(host);

  await store.newSession();
  await until(
    () => store.state.subagent === undefined,
    "the watch to be let go"
  );
  flush();

  expect(modal(host).open).toBe(false);
});

test("Back closes the modal rather than leaving the session", async () => {
  const host = paint(store);
  await delegate(host);
  await until(settled, "the delegated call to settle");

  await open(host);
  expect(history.state).toEqual({ pimModal: true });

  globalThis.dispatchEvent(new Event("popstate"));
  flush();

  expect(modal(host).open).toBe(false);
  expect(store.state.subagent).toBeUndefined();
});

test("a page reloaded mid-run reopens onto the same child", async () => {
  const first = paint(store);
  const release = harness.holdTurn();
  try {
    await delegate(first);

    store.dispose();
    store = await connect(store.state.sessionId);
    const host = paint(store);
    await until(() => opener(host) !== null, "the subagent row after a reload");

    await open(host);
    expect(modal(host).textContent).toContain(SUBAGENT_PROMPT);

    release();
    await until(
      () => childTexts().includes(SUBAGENT_ANSWER),
      "the child's answer"
    );
    flush();
    expect(modal(host).textContent).toContain(SUBAGENT_ANSWER);
  } finally {
    release();
  }
});

test("a modal open across a reconnect re-watches without doubling", async () => {
  const host = paint(store);
  const release = harness.holdTurn();
  try {
    await delegate(host);
    await open(host);
    const before = childTexts();

    await harness.dropGateway();
    await until(() => store.state.connection !== "open", "the socket to drop");
    harness.startGateway();
    await until(
      () => store.state.connection === "open",
      "the socket to return"
    );

    expect(store.state.subagent?.callId).toBe(SUBAGENT_CALL_ID);
    expect(childTexts()).toEqual(before);

    // The watch is live again, not just un-cleared.
    release();
    await until(
      () => childTexts().includes(SUBAGENT_ANSWER),
      "the child's answer after the reconnect"
    );
    flush();
    expect(modal(host).textContent).toContain(SUBAGENT_ANSWER);
    expect(
      childTexts().filter((text) => text === SUBAGENT_PROMPT)
    ).toHaveLength(1);
  } finally {
    release();
  }
});

test("the child's scroller unpins when scrolled up", async () => {
  const host = paint(store);
  await delegate(host);
  await until(settled, "the delegated call to settle");
  await open(host);
  const scroller = modal(host).querySelector<HTMLElement>(
    "div.overflow-y-auto"
  )!;
  expect(scroller.classList.contains("[overflow-anchor:none]")).toBe(true);

  grow(90, "still working on it");
  expect(scroller.textContent).toContain("still working on it");

  scroller.scrollTop = -120;
  scroller.dispatchEvent(new Event("scroll"));
  grow(91, "and one more thing");

  expect(scroller.textContent).toContain("and one more thing");
  expect(scroller.scrollTop).toBe(-120);
  expect(scroller.classList.contains("[overflow-anchor:none]")).toBe(false);
});

test("child history targets the watched call and re-arms when rewatch is ready", async () => {
  const { observers, restore } = fakeIntersection();
  const ready = { type: "response", id: "watch", success: true } as const;
  const sent = spyOn(store.client, "send").mockResolvedValue(ready);
  const host = mountPoint();
  const dispose = render(() => <SubagentModal store={store} />, host);
  try {
    await store.watch(SUBAGENT_CALL_ID);
    flush();
    const dialog = modal(host);
    expect(dialog.textContent).not.toContain("Loading earlier messages");

    grow(29, "latest child reply", 12);
    sent.mockRejectedValueOnce(new Error("socket closed"));
    observers.at(-1)!.report(true);
    const retry = () => dialog.textContent.includes("Retry");
    await until(retry, "the child history retry");

    const rewatch = Promise.withResolvers<typeof ready>();
    sent.mockReturnValueOnce(rewatch.promise);
    const { sessionId, cwd, pimVersion, piVersion } = store.state;
    store.ingest({
      type: "attached",
      sessionId,
      cwd,
      head: 0,
      start: 0,
      pimVersion: pimVersion!,
      piVersion: piVersion!,
    });
    flush();
    expect(retry()).toBe(true);

    rewatch.resolve(ready);
    await until(() => !retry(), "the child rewatch to re-arm history");
    sent.mockResolvedValueOnce({ ...ready, history: { start: 0, events: [] } });
    observers.at(-1)!.report(true);
    expect(sent.mock.calls.at(-1)).toEqual([
      { type: "history", sessionId, callId: SUBAGENT_CALL_ID, through: 12 },
    ]);
  } finally {
    dispose();
    sent.mockRestore();
    restore();
  }
});

test("a background job runs in the header until its result, which then speaks for it", async () => {
  const offline = new SessionStore({
    url: "ws://127.0.0.1:1",
    pickerDebounceMs: 0,
  });
  offline.client.send = (async () => ({
    type: "response",
    id: "1",
    success: true,
  })) as typeof offline.client.send;
  const view = spawnView("call_a", "audit the parser");
  const startedAt = Date.now() - 83_000;
  const events: readonly ServerEvent[] = [
    {
      type: "attached",
      sessionId: "s1",
      cwd: "/repo",
      head: 0,
      start: 0,
      pimVersion: "1.2.3",
      piVersion: "0.9.0",
    },
    {
      seq: 1,
      type: "tool_result",
      callId: "call_a",
      name: "subagent",
      view,
      isError: false,
      child: { jobId: "call_a", handle: "j1" },
    },
    jobs(
      job("call_a", {
        startedAt,
        contextTokens: 84_000,
        contextWindow: 200_000,
      })
    ),
  ];
  for (const event of events) {
    offline.ingest(event);
  }
  const host = mountPoint();
  render(() => <SubagentModal store={offline} />, host);
  await offline.watch("call_a");
  flush();
  const header = (): string =>
    modal(host).querySelector("header")!.textContent ?? "";

  expect(modal(host).open).toBe(true);
  expect(header()).toBe("j142.0%/200K1m 23s");
  const running = modal(host).querySelector("header [aria-label='Running']")!;
  expect(running.nextElementSibling?.textContent).toBe("j1");

  offline.ingest(
    jobs(
      job("call_a", {
        startedAt,
        activity: { label: "waiting on B3", since: startedAt + 80_000 },
        background: [
          {
            handle: "B3",
            startedAt: startedAt + 10_000,
            title: "bun run check",
          },
        ],
      })
    )
  );
  flush();
  expect(header()).toContain("Waiting on B3 for 3s");
  expect(modal(host).querySelector("details summary")?.textContent).toBe(
    "1 background command"
  );
  expect(modal(host).querySelector("details pre")?.textContent).toBe(
    "B3 · 1m 13s · bun run check"
  );

  offline.ingest(jobs(job("call_a", { startedAt, waitingForReply: true })));
  flush();
  expect(header()).toContain("Waiting for reply");
  expect(modal(host).querySelector("details")).toBeNull();

  offline.ingest(
    jobs(
      job("call_a", {
        startedAt,
        contextTokens: 144_000,
        contextWindow: 200_000,
      })
    )
  );
  flush();
  expect(header()).toBe("j172.0%/200K1m 23s");
  expect(modal(host).querySelector("header .text-rose-400")).not.toBeNull();

  offline.ingest(jobs());
  offline.ingest(result(2, "call_a", "done"));
  flush();
  expect(header()).toBe("j1 ⬝ 2 turns ⬝ $0.04 ⬝ 2.0%/200K");
  expect(
    modal(host).querySelector("header [aria-label='done']")
  ).not.toBeNull();
  offline.dispose();
});
