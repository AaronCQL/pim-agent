import "../test/dom";

import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { flush } from "solid-js";

import type { CommandDraft } from "#protocol/Command";
import { Shell } from "../App";
import { SessionStore } from "../session/SessionStore";
import { mountPoint } from "../test/dom";
import { GatewayHarness } from "../test/gateway";
import { job, jobs } from "../test/jobs";
import { Settings } from "./Settings";
import { SettingsModal } from "./SettingsModal";

let harness: GatewayHarness;
let store: SessionStore;
let dispose: (() => void) | undefined;
let commands: CommandDraft[];

beforeEach(async () => {
  localStorage.clear();
  sessionStorage.clear();
  harness = new GatewayHarness();
  await harness.start();
  store = new SessionStore({ url: harness.url, cwd: harness.tmp });
  await store.connect();
  commands = [];
  spyOn(store.client, "send").mockImplementation(async (command) => {
    commands.push(command);
    return { type: "response", id: "1", success: true, sessions: [] };
  });
});

afterEach(async () => {
  dispose?.();
  dispose = undefined;
  store.dispose();
  await harness.stop();
  mock.restore();
});

function paint(): HTMLElement {
  const host = mountPoint();
  dispose = render(
    () => (
      <SettingsModal
        open={true}
        store={store}
        settings={new Settings()}
        onClose={() => {}}
      />
    ),
    host
  );
  flush();
  return host;
}

function shell(): HTMLElement {
  const host = mountPoint();
  dispose = render(
    () => <Shell store={store} settings={new Settings()} />,
    host
  );
  flush();
  return host;
}

function button(host: HTMLElement): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>(
    '[aria-label="Update & Restart"]'
  )!;
}

test("settings restarts once, shows progress, and recovers from failure", () => {
  const host = paint();
  const restart = button(host);
  expect(restart.disabled).toBe(false);
  expect(restart.textContent).toBe("Update & Restart");
  restart.click();
  flush();
  expect(restart.textContent).toBe("Updating…");
  expect(commands.filter(({ type }) => type === "reload")).toEqual([
    { type: "reload" },
  ]);
  expect(restart.disabled).toBe(true);
  expect(restart.querySelector(".animate-spin")).not.toBeNull();
  restart.click();
  expect(commands.filter(({ type }) => type === "reload")).toHaveLength(1);
  store.ingest({
    type: "update_state",
    phase: "step",
    label: "build the web client",
  });
  flush();
  expect(restart.textContent).toBe("Updating…");
  store.ingest({
    type: "update_state",
    phase: "restarting",
    from: "1.0.0",
    to: "1.0.1",
    skipped: [],
  });
  flush();
  expect(restart.textContent).toBe("Restarting…");
  expect(restart.disabled).toBe(true);
  store.ingest({
    type: "update_state",
    phase: "failed",
    error: "build failed",
  });
  flush();
  expect(restart.disabled).toBe(false);
  expect(restart.textContent).toBe("Update & Restart");
  expect(restart.querySelector(".animate-spin")).toBeNull();
});

test("a page built from another version still updates the server rather than only reloading", () => {
  const host = paint();
  store.ingest({
    type: "attached",
    sessionId: store.state.sessionId,
    cwd: harness.tmp,
    head: 0,
    start: 0,
    pimVersion: "0.0.0-elsewhere",
    piVersion: "0.0.0",
  });
  flush();
  expect(store.update.state.stale).toBe(true);

  button(host).click();
  flush();
  expect(commands.filter(({ type }) => type === "reload")).toEqual([
    { type: "reload" },
  ]);
});

test("killing a turn in another session requires confirmation before force is sent", () => {
  const host = paint();
  store.ingest({
    type: "session_activity",
    sessionId: "other",
    status: "thinking",
  });
  flush();
  const confirm = spyOn(window, "confirm").mockReturnValue(false);
  button(host).click();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(commands.some(({ type }) => type === "reload")).toBe(false);
  confirm.mockReturnValue(true);
  button(host).click();
  expect(commands.filter(({ type }) => type === "reload")).toEqual([
    { type: "reload", force: true },
  ]);
});

test("killing this session's background jobs asks first too, counting the session once", () => {
  const host = paint();
  const asked =
    "Restarting will stop 1 running session. Update and restart anyway?";
  store.ingest(jobs(job("call_a")));
  flush();
  const confirm = spyOn(window, "confirm").mockReturnValue(false);
  button(host).click();
  expect(confirm).toHaveBeenLastCalledWith(asked);
  expect(commands.some(({ type }) => type === "reload")).toBe(false);

  store.ingest({
    type: "session_activity",
    sessionId: store.state.sessionId,
    status: "thinking",
  });
  flush();
  confirm.mockReturnValue(true);
  button(host).click();
  expect(confirm).toHaveBeenLastCalledWith(asked);
  expect(commands.filter(({ type }) => type === "reload")).toEqual([
    { type: "reload", force: true },
  ]);
});

test("another session's background jobs ask first too, and then force the reload", () => {
  const host = paint();
  store.ingest({
    type: "session_activity",
    sessionId: "other",
    status: "idle",
    jobs: 2,
  });
  flush();
  const confirm = spyOn(window, "confirm").mockReturnValue(true);
  button(host).click();
  expect(confirm).toHaveBeenLastCalledWith(
    "Restarting will stop 1 running session. Update and restart anyway?"
  );
  expect(commands.filter(({ type }) => type === "reload")).toEqual([
    { type: "reload", force: true },
  ]);
});

test("settings cannot send a restart on a disconnected socket", () => {
  const host = paint();
  store.client.close();
  flush();
  expect(button(host).disabled).toBe(true);
  button(host).click();
  expect(commands.some(({ type }) => type === "reload")).toBe(false);
});

test("the shell paints progress and a dismissible result outside the modal", () => {
  const host = shell();
  store.ingest({ type: "update_state", phase: "step", label: "bun install" });
  flush();
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    "bun install"
  );
  expect(
    host.querySelector('[role="status"]')?.firstElementChild?.textContent
  ).toContain("Updating…");
  store.ingest({
    type: "update_state",
    phase: "failed",
    error: "install failed",
  });
  flush();
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    "Update failed"
  );
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    "install failed"
  );
  host
    .querySelector<HTMLButtonElement>('[aria-label="Dismiss notification"]')!
    .click();
  flush();
  expect(host.querySelector('[role="status"]')).toBeNull();
});

test("a tab from another build is told which half is behind", () => {
  store.dispose();
  store = new SessionStore({ url: harness.url });
  const host = shell();
  store.ingest({
    type: "attached",
    sessionId: "s1",
    cwd: harness.tmp,
    head: 0,
    start: 0,
    pimVersion: "9.9.9",
    piVersion: "0.9.0",
  });
  flush();
  const toast = host.querySelector('[role="status"]')!;
  expect(toast.textContent).toContain("the server runs 9.9.9");
  expect(
    [...toast.querySelectorAll("button")].map((button) =>
      button.getAttribute("aria-label")
    )
  ).toEqual(["Dismiss notification"]);
});

test("the reloaded shell toasts success only after attaching and consumes the intent", async () => {
  const key = `pim.reload:${harness.url}`;
  sessionStorage.setItem(
    key,
    JSON.stringify({
      deadline: Date.now() + 180_000,
      phase: "loaded",
      target: { sessionId: store.state.sessionId, cwd: harness.tmp },
      skipped: "",
    })
  );
  store.dispose();
  store = new SessionStore({ url: harness.url });
  const host = shell();
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    "Restarting…"
  );
  await store.connect();
  flush();
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    "Updated & restarted"
  );
  expect(sessionStorage.getItem(key)).toBeNull();
});
