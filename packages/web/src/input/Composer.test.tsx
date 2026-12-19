import "../test/dom";

import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createSignal, flush } from "solid-js";

import type { PickerItem } from "#core/picker/PickerItem";
import type { AutoHandoffSettings } from "#core/shared/AutoHandoff";
import type { ServerEvent } from "#protocol/ServerEvent";
import { SessionStore } from "../session/SessionStore";
import { mountPoint } from "../test/dom";
import { job, jobs } from "../test/jobs";
import { until } from "#core/shared/fixtures/wait";
import { Composer } from "./Composer";

type Command = { readonly type: string } & Record<string, unknown>;

type Answer = (command: Command) => Promise<unknown> | unknown;

function attached(sessionId = "s1", head = 0): ServerEvent {
  return {
    type: "attached",
    sessionId,
    cwd: "/repo",
    head,
    start: 0,
    pimVersion: "1.2.3",
    piVersion: "0.9.0",
  };
}

function sessionState(extra: Record<string, unknown> = {}): ServerEvent {
  return {
    type: "session_state",
    writable: true,
    cwd: "/repo",
    model: "sonnet",
    thinking: "medium",
    cost: 0,
    status: "idle",
    ...extra,
  } as ServerEvent;
}

let realMatchMedia: typeof globalThis.matchMedia | undefined;
let realCreateObjectURL: typeof URL.createObjectURL;
let realRevokeObjectURL: typeof URL.revokeObjectURL;
let realFetch: typeof globalThis.fetch;

const previews: string[] = [];
const revoked: string[] = [];

function softKeyboard(): void {
  realMatchMedia ??= globalThis.matchMedia;
  const real = realMatchMedia.bind(globalThis);
  globalThis.matchMedia = ((query: string) =>
    query.includes("hover")
      ? { matches: false, addEventListener() {}, removeEventListener() {} }
      : real(query)) as typeof globalThis.matchMedia;
}

beforeEach(() => {
  localStorage.clear();
  previews.length = 0;
  revoked.length = 0;
  realCreateObjectURL = URL.createObjectURL;
  realRevokeObjectURL = URL.revokeObjectURL;
  realFetch = globalThis.fetch;
  URL.createObjectURL = (() => {
    const url = `blob:preview/${previews.length}`;
    previews.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as typeof URL.revokeObjectURL;
});

afterEach(() => {
  URL.createObjectURL = realCreateObjectURL;
  URL.revokeObjectURL = realRevokeObjectURL;
  globalThis.fetch = realFetch;
  if (realMatchMedia) {
    globalThis.matchMedia = realMatchMedia;
    realMatchMedia = undefined;
  }
});

function offline(): SessionStore {
  return new SessionStore({ url: "ws://127.0.0.1:1", pickerDebounceMs: 0 });
}

function answers(store: SessionStore, answer: Answer): readonly Command[] {
  const seen: Command[] = [];
  store.client.send = (async (command: Command) => {
    seen.push(command);
    const body = (await answer(command)) ?? {};
    return { type: "response", id: "1", success: true, ...body };
  }) as typeof store.client.send;
  return seen;
}

function rows(...values: readonly string[]): { readonly items: PickerItem[] } {
  return { items: values.map((value) => ({ value, label: value })) };
}

function commands(
  store: SessionStore,
  answer: (query: string) => readonly PickerItem[]
): readonly { readonly query: string; readonly limit: number | undefined }[] {
  const seen: { readonly query: string; readonly limit: number | undefined }[] =
    [];
  store.pickCommands = (async (query: string, limit?: number) => {
    seen.push({ query, limit });
    return answer(query);
  }) as typeof store.pickCommands;
  return seen;
}

function panel(host: HTMLElement): Element | undefined {
  return [...host.querySelectorAll("[popover]")].find(
    (element) => !element.className.includes("hidden")
  );
}

type Painted = {
  readonly host: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly card: HTMLElement;
  readonly trace: string[];
};

type ReviewProp = NonNullable<Parameters<typeof Composer>[0]["review"]>;

function paint(
  store: SessionStore,
  trace: string[] = [],
  review?: () => ReviewProp | undefined
): Painted {
  const host = mountPoint();
  render(
    () => (
      <Composer
        store={store}
        onSend={() => {
          trace.push("onSend");
        }}
        review={review?.()}
      />
    ),
    host
  );
  flush();
  const input = host.querySelector("textarea")!;
  return { host, input, card: input.parentElement!, trace };
}

function options(host: HTMLElement): readonly Element[] {
  const open = panel(host);
  return open === undefined
    ? []
    : [...open.querySelectorAll('[role="option"]')];
}

function type(input: HTMLTextAreaElement, text: string): void {
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
}

function press(
  input: HTMLTextAreaElement,
  key: string,
  modifiers: Partial<KeyboardEvent> = {}
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...modifiers,
  });
  input.dispatchEvent(event);
  return event;
}

function fire(
  target: EventTarget,
  name: string,
  payload: Record<string, unknown> = {}
): Event {
  const event = new Event(name, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(payload)) {
    Object.defineProperty(event, key, { value });
  }
  target.dispatchEvent(event);
  return event;
}

function png(name: string): File {
  return new File(["bytes"], name, { type: "image/png" });
}

type Uploads = {
  readonly started: File[];
  readonly settle: (name: string, body: unknown, ok?: boolean) => void;
};

function uploads(store: SessionStore): Uploads {
  const started: File[] = [];
  const waiting = new Map<string, (response: Response) => void>();
  globalThis.fetch = (async (_url: string, init: { body: FormData }) => {
    const file = init.body.get("file") as File;
    return new Promise<Response>((resolve) => {
      waiting.set(file.name, resolve);
    });
  }) as unknown as typeof fetch;
  const real = store.attachFile.bind(store);
  store.attachFile = ((file: File) => {
    started.push(file);
    return real(file);
  }) as typeof store.attachFile;
  return {
    started,
    settle: (name, body, ok = true) => {
      waiting.get(name)?.(Response.json(body, { status: ok ? 200 : 400 }));
      waiting.delete(name);
    },
  };
}

test("the picker closes for the token that was dismissed and opens on the next one", async () => {
  const store = offline();
  const seen = answers(store, () => rows("greeter.ts"));
  store.ingest(attached());
  const { host, input } = paint(store);

  type(input, "@gre");
  await until(() => options(host).length > 0, "the server's rows");
  expect(options(host)[0]?.textContent).toContain("greeter.ts");

  press(input, "Escape");
  flush();
  expect(options(host)).toHaveLength(0);
  expect(input.value).toBe("@gre");

  type(input, "@gret");
  await until(() => options(host).length > 0, "the picker to re-open");
  await until(
    () => seen.some((command) => command.query === "gret"),
    "the re-opened query to reach the server"
  );

  const sent = seen.length;
  type(input, "@gre ");
  flush();
  expect(options(host)).toHaveLength(0);
  // Queued behind the zero picker debounce, so a query it let through has been sent by now.
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush();
  expect(seen).toHaveLength(sent);
  expect(options(host)).toHaveLength(0);
});

test("a space ends the token, so a soft keyboard taking it back on Enter picks nothing", async () => {
  softKeyboard();
  const store = offline();
  answers(store, () => rows("src/a.ts"));
  store.ingest(attached());
  const { host, input } = paint(store);

  type(input, "@src/");
  await until(() => options(host).length > 0, "the file rows");
  type(input, "@src/ ");
  expect(options(host)).toHaveLength(0);

  // Gboard drops a dangling space before it sends the Enter.
  type(input, "@src/");
  await new Promise(setImmediate);
  flush();
  expect(options(host)).toHaveLength(0);
  expect(press(input, "Enter").defaultPrevented).toBe(false);
  flush();
  expect(input.value).toBe("@src/");

  type(input, "@src/a");
  await until(() => options(host).length > 0, "the picker for a new query");
});

test("a reply that arrives after a newer one never lands", async () => {
  const store = offline();
  const held = new Map<string, () => void>();
  const replies = new Map<string, Promise<unknown>>();
  answers(store, (command) => {
    const query = command.query as string;
    const reply = new Promise<void>((resolve) => {
      held.set(query, resolve);
    }).then(() => rows(`${query}-row.ts`));
    replies.set(query, reply);
    return reply;
  });
  store.ingest(attached());
  const { host, input } = paint(store);

  type(input, "@a");
  await until(() => held.has("a"), "the first query to reach the server");
  type(input, "@ab");
  await until(() => held.has("ab"), "the second query to reach the server");

  held.get("ab")!();
  await until(() => options(host).length > 0, "the second query's rows");
  expect(options(host)[0]?.textContent).toContain("ab-row.ts");

  held.get("a")!();
  await replies.get("a");
  // The rest of the reply's path to the picker is microtasks, all drained by the next macrotask.
  await new Promise(setImmediate);
  flush();
  expect(options(host)).toHaveLength(1);
  expect(options(host)[0]?.textContent).toContain("ab-row.ts");
});

test("a slash opens anywhere on a line, and a directory keeps it open", async () => {
  const store = offline();
  answers(store, () => rows("src/", "src/index.ts"));
  commands(store, () => [{ value: "/skill", label: "/skill" }]);
  store.ingest(attached());
  const { host, input } = paint(store);

  type(input, "/ski");
  await until(() => options(host).length > 0, "the command rows");
  expect(options(host)[0]?.textContent).toContain("/skill");

  type(input, "src/ski");
  flush();
  expect(options(host)).toHaveLength(0);

  type(input, "say /ski");
  await until(() => options(host).length > 0, "the rows for a mid-line slash");
  press(input, "Enter");
  flush();
  expect(input.value).toBe("say /skill ");

  type(input, "hi\n/ski");
  await until(() => options(host).length > 0, "the command rows again");

  press(input, "Enter");
  flush();
  expect(input.value).toBe("hi\n/skill ");
  expect(options(host)).toHaveLength(0);

  type(input, "@sr");
  await until(() => options(host).length > 0, "the file rows");
  press(input, "Enter");
  flush();
  expect(input.value).toBe("@src/");
  expect(input.selectionStart).toBe(5);
  await until(() => options(host).length > 0, "the picker to stay open");
});

test("a query nothing matches shows no picker at all", async () => {
  const store = offline();
  answers(store, () => rows());
  commands(store, () => []);
  store.ingest(attached());
  const { host, input } = paint(store);

  type(input, "@nope");
  await until(() => store.state.sessionId === "s1", "the attached session");
  flush();
  expect(panel(host)).toBeUndefined();

  type(input, "/nope");
  flush();
  expect(panel(host)).toBeUndefined();
});

test("pasting files uploads them; pasting words is left to the browser", async () => {
  const store = offline();
  answers(store, () => ({}));
  store.ingest(attached());
  const { input } = paint(store);
  const flow = uploads(store);

  const withFiles = fire(input, "paste", {
    clipboardData: { files: [png("one.png"), png("two.png")] },
  });
  expect(withFiles.defaultPrevented).toBe(true);
  await until(() => flow.started.length === 2, "both uploads to start");
  expect(flow.started.map((file) => file.name)).toEqual(["one.png", "two.png"]);

  const textOnly = fire(input, "paste", { clipboardData: { files: [] } });
  expect(textOnly.defaultPrevented).toBe(false);
  expect(flow.started).toHaveLength(2);
});

test("a drop uploads together, previews locally, and names what failed", async () => {
  const store = offline();
  answers(store, () => ({}));
  store.ingest(attached());
  const { host, input, card } = paint(store);
  const flow = uploads(store);

  fire(card, "dragover");
  flush();
  expect(card.className).toContain("ring-indigo-400");
  expect(card.className).not.toContain("ring-neutral-700");
  fire(card, "dragleave");
  flush();
  expect(card.className).toContain("ring-neutral-700");

  fire(card, "drop", {
    dataTransfer: { files: [png("one.png"), png("two.png")] },
  });
  await until(() => flow.started.length === 2, "both uploads to start");
  flush();
  expect(card.className).toContain("ring-neutral-700");

  const tiles = (): readonly HTMLImageElement[] => [
    ...host.querySelectorAll("img"),
  ];
  expect(tiles().map((tile) => tile.getAttribute("src"))).toEqual([
    "blob:preview/0",
    "blob:preview/1",
  ]);
  expect(tiles()[0]?.className).toContain("opacity-50");

  flow.settle("one.png", {
    id: "a1",
    url: "/attachment/s1/one.png",
    isImage: true,
  });
  await until(() => store.attachmentsOf("s1").length === 1, "the stored file");
  flush();
  expect(revoked).toEqual(["blob:preview/0"]);
  expect(tiles().map((tile) => tile.getAttribute("src"))).toEqual([
    "http://127.0.0.1:1/attachment/s1/one.png",
    "blob:preview/1",
  ]);

  flow.settle("two.png", { error: "disk full" }, false);
  await until(
    () => host.textContent?.includes("two.png: disk full") === true,
    "the failure line"
  );
  flush();
  expect(revoked).toEqual(["blob:preview/0", "blob:preview/1"]);
  expect(host.querySelector<HTMLElement>("p.text-rose-400")?.textContent).toBe(
    "two.png: disk full"
  );

  const chooser = host.querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(chooser, "files", {
    configurable: true,
    value: [png("three.png")],
  });
  chooser.value = "";
  fire(chooser, "change");
  await until(() => flow.started.length === 3, "the chosen upload");
  expect(chooser.value).toBe("");
  flow.settle("three.png", {
    id: "a3",
    url: "/attachment/s1/three.png",
    isImage: true,
  });
  await until(() => store.attachmentsOf("s1").length === 2, "the second file");
  flush();
  expect(host.querySelector("p.text-rose-400")).toBeNull();
  expect(input.value).toBe("");
});

test("the one button sends, steers or stops, and never takes the focus", async () => {
  const store = offline();
  answers(store, () => ({}));
  const said: string[] = [];
  let release!: () => void;
  store.prompt = (async (text: string) => {
    said.push(text);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return true;
  }) as typeof store.prompt;
  store.ingest(attached());
  store.ingest(sessionState());
  const trace: string[] = [];
  const { host, input } = paint(store, trace);
  const button = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);

  expect(button("Send")).not.toBeNull();
  button("Send")!.click();
  flush();
  expect(said).toEqual([]);

  type(input, "hello");
  button("Send")!.click();
  flush();
  expect(trace).toEqual(["onSend"]);
  expect(said).toEqual(["hello"]);
  expect(input.value).toBe("");
  expect(options(host)).toHaveLength(0);
  release();

  const tap = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  button("Send")!.dispatchEvent(tap);
  expect(tap.defaultPrevented).toBe(true);
  const grab = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  host
    .querySelector<HTMLButtonElement>('[aria-label="Attach files"]')!
    .dispatchEvent(grab);
  expect(grab.defaultPrevented).toBe(true);

  store.ingest(sessionState({ status: "tool" }));
  flush();
  expect(button("Stop")).not.toBeNull();
  expect(button("Steer")).toBeNull();

  type(input, "actually");
  flush();
  expect(button("Steer")).not.toBeNull();
  expect(button("Stop")).toBeNull();

  type(input, "");
  const flow = uploads(store);
  fire(host.querySelector("textarea")!, "paste", {
    clipboardData: { files: [png("shot.png")] },
  });
  await until(() => flow.started.length === 1, "the upload to start");
  flow.settle("shot.png", {
    id: "a1",
    url: "/attachment/s1/shot.png",
    isImage: true,
  });
  await until(() => store.attachmentsOf("s1").length === 1, "the stored file");
  flush();
  expect(button("Steer")).not.toBeNull();
  expect(button("Stop")).toBeNull();

  button("Steer")!.click();
  flush();
  expect(said).toEqual(["hello", ""]);
  release();
});

test("jobs alone offer Stop, words typed over them are a send, and an idle cancel puts Send back", async () => {
  const store = offline();
  const seen = answers(store, (command) => {
    if (command.type === "cancel") {
      store.ingest(jobs());
    }
    return { restored: [] };
  });
  store.ingest(attached());
  store.ingest(sessionState());
  store.ingest(jobs(job("a")));
  const { host, input } = paint(store);
  const button = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);

  expect(button("Stop")).not.toBeNull();
  expect(
    host.querySelector("section[aria-label='Background jobs']")
  ).not.toBeNull();

  type(input, "what is it doing?");
  expect(button("Send")).not.toBeNull();
  expect(button("Steer")).toBeNull();

  type(input, "");
  button("Stop")!.click();
  await until(() => seen.length === 1, "the cancel");
  flush();
  expect(seen).toEqual([{ type: "cancel", sessionId: "s1" }]);
  expect(button("Stop")).toBeNull();
  expect(button("Send")).not.toBeNull();

  store.ingest(jobs(job("b")));
  flush();
  expect(press(input, "Escape", { isComposing: true }).defaultPrevented).toBe(
    false
  );
  expect(seen).toHaveLength(1);
  expect(press(input, "Escape").defaultPrevented).toBe(true);
  await until(() => seen.length === 2, "the second cancel");
  flush();
  expect(button("Send")).not.toBeNull();

  expect(press(input, "Escape").defaultPrevented).toBe(false);
});

test("the pills say spend and context fill, coloured by the ramp", () => {
  const store = offline();
  store.ingest(attached());
  store.ingest(sessionState());
  const { host } = paint(store);
  const fill = (): HTMLElement | undefined =>
    [...host.querySelectorAll("div")].find(
      (node) =>
        node.className.includes("px-2.5") &&
        node.textContent?.includes("%") === true
    );

  expect(host.textContent).not.toContain("$");
  expect(fill()).toBeUndefined();

  store.ingest(sessionState({ cost: 0.1234 }));
  flush();
  expect(host.textContent).toContain("$0.123");

  store.ingest(sessionState({ cost: 0.1234, contextPercent: 12.34 }));
  flush();
  expect(fill()?.textContent).toBe("12.3%");
  expect(fill()?.className).toContain("text-neutral-350");

  store.ingest(sessionState({ cost: 0, contextPercent: 40 }));
  flush();
  expect(host.textContent).not.toContain("$");
  expect(fill()?.className).toContain("text-neutral-350");

  store.ingest(sessionState({ cost: 0, contextPercent: 40.1 }));
  flush();
  expect(fill()?.className).toContain("text-amber-400");

  store.ingest(sessionState({ cost: 0, contextPercent: 69.9 }));
  flush();
  expect(fill()?.className).toContain("text-amber-400");

  store.ingest(sessionState({ cost: 0, contextPercent: 70 }));
  flush();
  expect(fill()?.className).toContain("text-rose-400");

  store.ingest(
    sessionState({ cost: 0, contextPercent: 70, contextWindow: 1_000_000 })
  );
  flush();
  expect(fill()?.textContent).toBe("70.0%/1.0M");
});

test("Enter sends where there is a keyboard and a modifier where there is not", async () => {
  const store = offline();
  answers(store, () => ({ thinkingLevels: ["off", "medium", "high"] }));
  const said: string[] = [];
  store.prompt = (async (text: string) => {
    said.push(text);
    return true;
  }) as typeof store.prompt;
  store.ingest(attached());
  store.ingest(sessionState());
  const { input } = paint(store);

  expect(input.getAttribute("enterkeyhint")).toBe("send");
  type(input, "hello");
  expect(press(input, "Enter", { shiftKey: true }).defaultPrevented).toBe(
    false
  );
  flush();
  expect(input.value).toBe("hello");
  expect(said).toEqual([]);

  expect(press(input, "Enter").defaultPrevented).toBe(true);
  flush();
  expect(said).toEqual(["hello"]);
  expect(input.value).toBe("");

  const asked: string[] = [];
  store.client.send = (async (command: Command) => {
    if (command.type === "set_thinking") {
      asked.push(command.value as string);
    }
    return {
      type: "response",
      id: "1",
      success: true,
      models: [],
      thinkingLevels: ["off", "medium", "high"],
    };
  }) as typeof store.client.send;
  expect(press(input, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
  await until(() => asked.length === 1, "the level after medium");
  expect(asked).toEqual(["high"]);

  store.cancel = (async () => "what pi was holding") as typeof store.cancel;
  store.ingest(sessionState({ status: "tool" }));
  flush();
  type(input, "one more thing");
  expect(press(input, "Escape").defaultPrevented).toBe(true);
  await until(
    () => input.value.startsWith("what pi was holding"),
    "the queue to come back"
  );
  expect(input.value).toBe("what pi was holding\n\none more thing");
});

test("with no physical keyboard Enter is the newline and a modifier is the send", () => {
  softKeyboard();
  const store = offline();
  answers(store, () => ({}));
  const said: string[] = [];
  store.prompt = (async (text: string) => {
    said.push(text);
    return true;
  }) as typeof store.prompt;
  store.ingest(attached());
  store.ingest(sessionState());
  const { input } = paint(store);

  expect(input.getAttribute("enterkeyhint")).toBe("enter");
  type(input, "hello");
  expect(press(input, "Enter").defaultPrevented).toBe(false);
  flush();
  expect(said).toEqual([]);
  expect(input.value).toBe("hello");

  press(input, "Enter", { ctrlKey: true });
  flush();
  expect(said).toEqual(["hello"]);

  type(input, "again");
  press(input, "Enter", { metaKey: true });
  flush();
  expect(said).toEqual(["hello", "again"]);
});

test("switching session swaps the box, the rows and the files", async () => {
  const store = offline();
  answers(store, () => rows("greeter.ts"));
  store.ingest(attached("s1"));
  const { host, input } = paint(store);
  const flow = uploads(store);

  type(input, "@gre");
  await until(() => options(host).length > 0, "the server's rows");
  press(input, "Escape");
  flush();
  expect(panel(host)).toBeUndefined();
  fire(input, "paste", { clipboardData: { files: [png("shot.png")] } });
  await until(() => flow.started.length === 1, "the upload to start");
  flush();
  expect(host.querySelectorAll("img")).toHaveLength(1);

  store.ingest(attached("s2"));
  flush();
  expect(input.value).toBe("");
  expect(options(host)).toHaveLength(0);
  expect(host.querySelectorAll("img")).toHaveLength(0);

  flow.settle("shot.png", {
    id: "a1",
    url: "/attachment/s1/shot.png",
    isImage: true,
  });
  await until(() => store.attachmentsOf("s1").length === 1, "the stored file");
  flush();
  expect(host.querySelectorAll("img")).toHaveLength(0);

  store.ingest(attached("s1"));
  flush();
  expect(input.value).toBe("@gre");
  expect(host.querySelectorAll("img")).toHaveLength(1);
  expect(options(host)).toHaveLength(0);
  expect(panel(host)).toBeUndefined();

  type(input, "@gret");
  await until(() => options(host).length > 0, "the rows for the next token");
});

test("only a new session takes the focus, and with it a phone's keyboard", () => {
  const store = offline();
  const { input } = paint(store);
  expect(document.activeElement).not.toBe(input);

  store.ingest(attached("old", 4));
  flush();
  expect(document.activeElement).not.toBe(input);

  store.ingest(attached("new"));
  flush();
  expect(document.activeElement).toBe(input);
});

test("one pill opens the main agent's and the subagents' model and effort", async () => {
  const store = offline();
  const seen = answers(store, () => ({
    models: [
      {
        id: "sonnet",
        label: "Sonnet",
        provider: "test",
        thinkingLevels: ["off", "medium"],
      },
      {
        id: "haiku",
        label: "Haiku",
        provider: "test",
        thinkingLevels: ["off", "low"],
      },
    ],
  }));
  store.ingest(attached());
  store.ingest(sessionState());
  const { host } = paint(store);
  const titled = (title: string): HTMLButtonElement =>
    host.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!;
  const choose = async (title: string, label: string): Promise<void> => {
    const menu = titled(title);
    menu.click();
    flush();
    const row = (): HTMLElement | undefined =>
      [
        ...menu.parentElement!.querySelectorAll<HTMLElement>('[role="option"]'),
      ].find((option) => option.textContent.includes(label));
    await until(() => row() !== undefined, `${label} under ${title}`);
    row()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    flush();
  };

  const pill = titled("Model and effort");
  expect(pill.textContent).toBe("sonnet(medium)");
  pill.click();
  flush();
  expect(titled("Subagent model").textContent).toBe("Inherit");

  await choose("Subagent model", "Haiku");
  expect(seen.at(-1)).toMatchObject({ type: "set_subagent", model: "haiku" });

  store.ingest(sessionState({ subagent: { model: "haiku", thinking: "low" } }));
  flush();
  expect(titled("Subagent model").textContent).toBe("Haiku");
  expect(titled("Model and effort · subagents differ").textContent).toBe(
    "sonnet(medium)*"
  );

  await choose("Subagent effort", "Inherit");
  expect(seen.at(-1)).toMatchObject({ type: "set_subagent", thinking: null });

  expect(titled("Subagent backup").textContent).toBe("No backup");
  await choose("Subagent backup", "Haiku");
  expect(seen.at(-1)).toMatchObject({ type: "set_subagent", backup: "haiku" });
  store.ingest(sessionState({ subagent: { backup: "haiku" } }));
  flush();
  expect(titled("Subagent backup").textContent).toBe("Haiku");
  await choose("Subagent backup", "No backup");
  expect(seen.at(-1)).toMatchObject({ type: "set_subagent", backup: null });
});

test("auto-handoff saves a default and one override per distinct selected model", async () => {
  const store = offline();
  const main = "test/sonnet";
  const child = "test/haiku";
  const backup = "other/haiku";
  let settings: AutoHandoffSettings = {
    default: 70,
    models: { [child]: false },
  };
  const seen = answers(store, (command) => {
    if (command.type === "list_models") {
      return {
        models: [main, child, backup].map((id) => ({
          id,
          provider: id.split("/")[0],
          label: id,
          thinkingLevels: [],
        })),
        autoHandoff: settings,
      };
    }
    if (command.type === "set_auto_handoff" && command.percent === 50) {
      return { success: false };
    }
  });
  store.ingest(attached());
  store.ingest(
    sessionState({ model: main, subagent: { model: child, backup: child } })
  );
  const { host } = paint(store);
  host
    .querySelector<HTMLButtonElement>(
      'button[title="Model and effort · subagents differ"]'
    )!
    .click();
  flush();
  const fields = () =>
    host.querySelectorAll<HTMLInputElement>('input[type="number"]');
  await until(
    () => fields().length === 3,
    "default, main and shared child/backup thresholds"
  );
  const field = (name: string) =>
    host.querySelector<HTMLInputElement>(
      `[aria-label="${name} handoff percentage"]`
    )!;
  const set = (name: string, value: string) => {
    const input = field(name);
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const button = (name: string, label: string) =>
    [
      ...host.querySelectorAll<HTMLButtonElement>(
        `[role="group"][aria-label="${name}"] button`
      ),
    ].find((el) => el.textContent === label)!;
  expect(field("Default").value).toBe("70");
  expect(button(child, "Off").getAttribute("aria-pressed")).toBe("true");
  set("Default", "100");
  expect(field("Default").value).toBe("70");
  settings = { ...settings, default: 99 };
  set("Default", "99");
  await until(() => field(main).placeholder === "99", "inherited percentage");
  settings = { ...settings, models: {} };
  button(child, "Inherit").click();
  await until(() => field(child).placeholder === "99", "cleared override");
  store.ingest(
    sessionState({ model: main, subagent: { model: child, backup } })
  );
  flush();
  expect(fields()).toHaveLength(4);
  settings = { default: false, models: { [backup]: 1, [main]: false } };
  set(backup, "1");
  button(main, "Off").click();
  button("Default", "Off").click();
  expect(seen.filter(({ type }) => type === "set_auto_handoff")).toEqual([
    { type: "set_auto_handoff", model: null, percent: 99 },
    { type: "set_auto_handoff", model: child, percent: null },
    { type: "set_auto_handoff", model: backup, percent: 1 },
    { type: "set_auto_handoff", model: main, percent: false },
    { type: "set_auto_handoff", model: null, percent: false },
  ]);
  await until(() => field("Default").value === "", "disabled default");
  set(backup, "50");
  await until(
    () => host.querySelector('[role="alert"]') !== null,
    "refused save"
  );
  expect(field(backup).value).toBe("1");
});

test("a foreign lease wears the reason and keeps the words typed", async () => {
  const store = offline();
  const seen = answers(store, () => ({}));
  store.ingest(attached());
  store.ingest(sessionState());
  const { host, input } = paint(store);

  type(input, "your turn is mine now");
  store.ingest(
    sessionState({ writable: false, heldBy: { frontend: "tui", pid: 42 } })
  );
  flush();

  expect(input.disabled).toBe(true);
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    "Running in the terminal"
  );

  press(input, "Enter");
  host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click();
  flush();
  expect(seen).toEqual([]);
  expect(input.value).toBe("your turn is mine now");

  store.ingest(sessionState());
  flush();
  expect(input.disabled).toBe(false);
  expect(host.querySelector('[role="status"]')).toBeNull();

  host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click();
  await until(
    () => seen.length === 1,
    "the message to go once the lease frees"
  );
  expect(seen[0]?.text).toBe("your turn is mine now");
});

function reviewProp(
  count: () => number,
  trace: string[],
  block = "REVIEW BLOCK"
): ReviewProp {
  return {
    get count() {
      return count();
    },
    text: () => block,
    sent: () => {
      trace.push("sent");
    },
    discard: () => {
      trace.push("discard");
    },
    open: () => {
      trace.push("open");
    },
  };
}

test("the review chip counts, opens and discards, and hides at zero", () => {
  const store = offline();
  answers(store, () => ({}));
  store.ingest(attached());
  store.ingest(sessionState());
  const [count, setCount] = createSignal(0);
  const trace: string[] = [];
  const prop = reviewProp(count, trace);
  const { host } = paint(store, [], () => prop);
  const chip = (): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>('[aria-label="Read the review"]');

  expect(chip()).toBeNull();

  setCount(2);
  flush();
  expect(chip()?.textContent).toBe("2 comments");

  setCount(1);
  flush();
  expect(chip()?.textContent).toBe("1 comment");

  chip()!.click();
  flush();
  expect(trace).toEqual(["open"]);

  host
    .querySelector<HTMLButtonElement>('[aria-label="Discard the review"]')!
    .click();
  flush();
  expect(trace).toEqual(["open", "discard"]);

  setCount(0);
  flush();
  expect(chip()).toBeNull();
});

test("one message carries the review above the words, and only a send clears it", async () => {
  const store = offline();
  answers(store, () => ({}));
  const said: string[] = [];
  const sent: string[] = [];
  let goes = true;
  store.prompt = (async (text: string) => {
    said.push(text);
    return goes;
  }) as typeof store.prompt;
  store.ingest(attached());
  store.ingest(sessionState());
  const { host, input } = paint(store, [], () => ({
    count: 2,
    text: () => "REVIEW BLOCK",
    // Records what went, so a refused send cannot pass for a sent one.
    sent: () => {
      sent.push(said[said.length - 1] ?? "");
    },
    discard: () => {},
    open: () => {},
  }));
  const send = (): void => {
    host.querySelector<HTMLButtonElement>('[aria-label="Send"]')!.click();
  };

  type(input, "have a look");
  send();
  await until(() => sent.length === 1, "the review to be reported sent");
  expect(said).toEqual(["REVIEW BLOCK\n\n---\n\nhave a look"]);

  goes = false;
  type(input, "again");
  send();
  await until(() => said.length === 2, "the message the store refuses");
  expect(said[1]).toBe("REVIEW BLOCK\n\n---\n\nagain");

  goes = true;
  send();
  await until(() => sent.length === 2, "the review sent on its own");
  expect(said[2]).toBe("REVIEW BLOCK");
  expect(sent).toEqual(["REVIEW BLOCK\n\n---\n\nhave a look", "REVIEW BLOCK"]);
});
