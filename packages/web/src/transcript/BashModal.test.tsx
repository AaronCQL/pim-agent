import "../test/dom";

import { appendFile, rm } from "node:fs/promises";
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { flush } from "solid-js";

import { until } from "#core/shared/fixtures/wait";
import { Shell } from "../App";
import { SessionStore } from "../session/SessionStore";
import { Settings } from "../settings/Settings";
import { mountPoint } from "../test/dom";
import {
  BASH_COMMAND,
  BASH_FIRST_LINE,
  bashLog,
  GatewayHarness,
} from "../test/gateway";
import { screenText } from "./BashModal";

let harness: GatewayHarness;
let store: SessionStore;

beforeEach(async () => {
  localStorage.clear();
  harness = new GatewayHarness();
  await harness.start();
  store = new SessionStore({
    url: harness.url,
    cwd: harness.tmp,
    pickerDebounceMs: 0,
    retryMs: 0,
  });
  await store.connect();
});

afterEach(async () => {
  store.dispose();
  await harness.stop();
});

function paint(): HTMLElement {
  const host = mountPoint();
  render(() => <Shell store={store} settings={new Settings()} />, host);
  flush();
  return host;
}

function modal(host: HTMLElement): HTMLDialogElement {
  return host.querySelector<HTMLDialogElement>("dialog[aria-label='Bash']")!;
}

async function started(host: HTMLElement): Promise<HTMLButtonElement> {
  await store.prompt("build it");
  let row: HTMLButtonElement | undefined;
  await until(() => {
    flush();
    row = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) =>
        button.textContent?.startsWith("Bash") &&
        button.textContent.includes("started")
    );
    return row !== undefined;
  }, "the started bash row");
  return row!;
}

test("a started bash row opens its output and follows what the job appends", async () => {
  const host = paint();
  const row = await started(host);
  expect(row.textContent).toContain(BASH_COMMAND);

  row.click();
  await until(() => {
    flush();
    return (
      modal(host).open && modal(host).textContent.includes(BASH_FIRST_LINE)
    );
  }, "the log's first line in the modal");

  await appendFile(bashLog(), "compiling 2 of 3\n");
  await until(() => {
    flush();
    return modal(host).textContent.includes("compiling 2 of 3");
  }, "the appended line");

  store.unwatchBash();
  flush();
  expect(modal(host).open).toBe(false);
});

test("a job whose logs were swept says so", async () => {
  const host = paint();
  const row = await started(host);
  await rm(bashLog());

  row.click();
  await until(() => {
    flush();
    return modal(host).textContent.includes("The job's logs are gone");
  }, "the gone notice");
  expect(modal(host).textContent).not.toContain("what it reported");
});

test("the screen keeps what a terminal would show", () => {
  expect(screenText("\x1b[32mok\x1b[0m\n")).toBe("ok\n");
  expect(screenText("10%\r50%\r100%\ndone")).toBe("100%\ndone");
  expect(screenText("line\r\n")).toBe("line\n");
  expect(screenText("\x1b]0;title\x07plain")).toBe("plain");
});
