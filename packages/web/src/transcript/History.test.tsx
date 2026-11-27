import "../test/dom";

import { render } from "@solidjs/web";
import { expect, mock, test } from "bun:test";
import { createSignal, flush } from "solid-js";

import { until } from "#core/shared/fixtures/wait";
import { mountPoint } from "../test/dom";
import { fakeIntersection } from "../test/intersection";
import { History } from "./History";

test("history re-arms on the next page or attachment, not after a failed load", async () => {
  const { observers, restore } = fakeIntersection();
  const [attachment, setAttachment] = createSignal(Symbol());
  const [start, setStart] = createSignal<number>();
  const loadOlder = mock(async (): Promise<void> => {
    throw new Error("socket closed");
  });
  const root = mountPoint();
  const dispose = render(
    () => (
      <History
        attachment={attachment()}
        start={start()}
        scroller={() => root}
        loadOlder={loadOlder}
      />
    ),
    root
  );
  const loading = "Loading earlier messages";
  const retry = () => root.querySelector("button");

  async function fail() {
    const observer = observers.at(-1)!;
    const calls = loadOlder.mock.calls.length;
    observer.report(false);
    expect(loadOlder).toHaveBeenCalledTimes(calls);
    observer.report(true);
    await until(() => retry() !== null, "the Retry button");
    expect(root.textContent).toContain("Couldn't load earlier messages");
    expect(root.textContent).not.toContain(loading);
    expect(observer.disconnected).toBe(true);
    observer.report(true);
    expect(loadOlder).toHaveBeenCalledTimes(calls + 1);
  }

  try {
    expect(root.textContent).not.toContain(loading);
    setStart(12);
    flush();
    expect(observers.at(-1)?.options.root).toBe(root);
    expect(observers.at(-1)?.row?.textContent).toContain(loading);
    await fail();

    loadOlder.mockImplementationOnce(async () => {
      setStart(4);
    });
    retry()!.click();
    flush();
    expect(retry()).toBeNull();
    await fail();

    setAttachment(Symbol());
    flush();
    expect(retry()).toBeNull();
    const last = observers.at(-1)!;
    loadOlder.mockImplementationOnce(async () => {
      setStart(0);
    });
    last.report(true);
    flush();
    expect(root.textContent).not.toContain(loading);
    expect(last.disconnected).toBe(true);
    last.report(true);
    expect(loadOlder).toHaveBeenCalledTimes(4);
  } finally {
    dispose();
    restore();
  }
});
