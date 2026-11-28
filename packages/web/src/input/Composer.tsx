import {
  createEffect,
  createMemo,
  createSignal,
  Show,
  untrack,
} from "solid-js";
import type { JSX } from "@solidjs/web/jsx-runtime";

import type { PickerItem } from "#core/picker/PickerItem";
import { activeToken, applyCompletion, tokenKey } from "#core/picker/token";
import type { SessionStore } from "../session/SessionStore";
import { comments } from "../diff/Comments";
import { Review } from "../diff/Review";
import { PILL } from "../ui/classes";
import { Combobox, createComboboxNavigation } from "../ui/Combobox";
import { createMediaQuery, KEYBOARD } from "../ui/media";
import { Attachments, type AttachmentTile } from "../view/Attachments";
import { ClankChip } from "./ClankChip";
import { Readouts } from "./Readouts";
import { JobsDock } from "./JobsDock";
import { ModelModal } from "./ModelModal";
import { createUploads } from "./uploads";

function sends(event: KeyboardEvent, keyboard: boolean): boolean {
  if (event.ctrlKey || event.metaKey) {
    return true;
  }
  return keyboard && !event.shiftKey;
}

// Keeps focus in the textarea so the soft keyboard doesn't retract before the click lands.
export function keepFocus(event: MouseEvent): void {
  event.preventDefault();
}

export function Composer(props: {
  readonly store: SessionStore;
  readonly onSend: () => void;
  /** Trails the readouts above the card. */
  readonly chips?: JSX.Element;
  /** A new object each time, so recalling the same text twice still fires. */
  readonly recalled?: { readonly text: string };
  /** Pending diff comments, sent ahead of the typed draft. */
  readonly review?: {
    readonly count: number;
    readonly text: () => string;
    /** Called only once `prompt` reports the message was sent. */
    readonly sent: () => void;
    readonly discard: () => void;
    readonly open: () => void;
  };
}) {
  const [text, setText] = createSignal("");
  const [caret, setCaret] = createSignal(0);
  const [items, setItems] = createSignal<readonly PickerItem[]>([]);
  const [dismissed, setDismissed] = createSignal("");
  const [dropping, setDropping] = createSignal(false);
  const uploads = createUploads(props.store);
  const keyboard = createMediaQuery(KEYBOARD);
  const [choosing, setChoosing] = createSignal(false);
  let input!: HTMLTextAreaElement;
  let chooser!: HTMLInputElement;
  let card!: HTMLDivElement;
  let generation = 0;

  // User edits must go through here so the store's draft stays in sync.
  function edit(next: string): void {
    setText(next);
    props.store.setDraftText(next);
  }

  const token = createMemo(() => activeToken(text(), caret()));
  const key = createMemo(() => tokenKey(token()));
  const open = createMemo(
    () => key() !== "" && dismissed() !== key() && items().length > 0
  );
  const attachments = createMemo(() =>
    props.store.attachmentsOf(props.store.state.sessionId)
  );
  const tiles = createMemo<readonly AttachmentTile[]>(() => {
    const sessionId = props.store.state.sessionId;
    return [
      ...attachments().map((file) => ({
        key: file.id,
        name: file.name,
        url: file.url,
        isImage: file.isImage,
        onRemove: () => {
          props.store.detachFile(sessionId, file.id);
        },
      })),
      ...uploads.tiles(),
    ];
  });
  const stops = createMemo(
    () =>
      props.store.isStoppable() &&
      text().trim() === "" &&
      attachments().length === 0
  );
  const held = createMemo(() => props.store.heldNotice());
  const pending = createMemo(() =>
    props.review !== undefined && props.review.count > 0
      ? props.review
      : undefined
  );
  const ownSubagents = createMemo(
    () =>
      props.store.state.subagentModel !== "" ||
      props.store.state.subagentThinking !== "" ||
      props.store.state.subagentBackup !== ""
  );

  createEffect(
    () => key(),
    () => {
      void refine();
    }
  );

  createEffect(
    () => props.recalled,
    (held) => {
      if (held) {
        reclaim(held.text);
      }
    }
  );

  createEffect(
    () => props.store.state.sessionId,
    (sessionId) => {
      const held = untrack(() => props.store.draftText(sessionId));
      setText(held);
      setCaret(held.length);
      setItems([]);
      setDismissed("");
      uploads.reset();
      input.value = held;
      const fresh = untrack(
        () =>
          !props.store.state.loading && props.store.state.durable.length === 0
      );
      // A scripted focus raises no soft keyboard, so on touch it only leaves a focused field for the next tap anywhere to summon one.
      if (sessionId !== "" && fresh && untrack(keyboard)) {
        input.focus();
      }
    }
  );

  async function refine(): Promise<void> {
    const mine = ++generation;
    const active = untrack(token);
    if (!active) {
      setItems([]);
      return;
    }
    const rows =
      active.kind === "file"
        ? ((await props.store.files.rank(active.query, {})) ?? [])
        : await props.store.pickCommands(active.query);
    if (mine === generation) {
      setItems(rows);
    }
  }

  const navigation = createComboboxNavigation({
    count: () => items().length,
    open,
    onSelect: (index) => {
      commit(index);
    },
    onDismiss: () => {
      setDismissed(key());
    },
  });

  function commit(index: number): void {
    const active = token();
    const item = items()[index];
    if (!active || !item) {
      return;
    }
    const completion = applyCompletion(text(), caret(), active, item);
    edit(completion.text);
    setCaret(completion.caret);
    setDismissed(
      completion.keepOpen
        ? ""
        : tokenKey(activeToken(completion.text, completion.caret))
    );
    input.value = completion.text;
    input.setSelectionRange(completion.caret, completion.caret);
    input.focus();
  }

  function track(): void {
    const before = untrack(token);
    const grew = input.value.length > untrack(text).length;
    const at = input.selectionStart ?? input.value.length;
    edit(input.value);
    setCaret(at);
    // Whitespace ends the token for good: Gboard deletes a trailing space ahead of its Enter, which would revive the picker and commit its first row.
    if (
      before &&
      grew &&
      /\s/.test(input.value[at - 1] ?? "") &&
      !activeToken(input.value, at)
    ) {
      setDismissed(tokenKey(before));
    }
  }

  async function submit(): Promise<void> {
    const draft = text();
    const review = pending();
    const carried = review === undefined ? "" : review.text();
    if (
      (draft.trim() === "" && attachments().length === 0 && carried === "") ||
      held()
    ) {
      return;
    }
    setText("");
    setCaret(0);
    setItems([]);
    input.value = "";
    props.onSend();
    const went = await props.store.prompt(
      [carried, draft].filter(Boolean).join(Review.DIVIDER)
    );
    if (went && review !== undefined) {
      review.sent();
    }
  }

  async function stop(): Promise<void> {
    reclaim(await props.store.cancel());
  }

  function reclaim(restored: string): void {
    if (restored === "") {
      return;
    }
    const next = [restored, untrack(text)]
      .filter((part) => part.trim())
      .join("\n\n");
    edit(next);
    setCaret(next.length);
    input.value = next;
    input.focus();
  }

  return (
    <div class="pointer-events-auto relative w-full max-w-3xl">
      <div class="pointer-events-none absolute inset-x-0 bottom-full mb-2 flex items-center gap-2">
        <ClankChip store={props.store} />
        <div class="ml-auto flex items-center gap-2">
          <Readouts store={props.store} />
          {props.chips}
        </div>
      </div>

      <JobsDock store={props.store} />

      <Show when={props.store.state.error ?? uploads.failed()}>
        {(message) => (
          <p class="mb-2 truncate text-sm text-rose-400">{message()}</p>
        )}
      </Show>

      <div
        ref={(element: HTMLDivElement) => {
          card = element;
        }}
        class={{
          "relative space-y-3 rounded-lg bg-neutral-850 p-4 ring-1": true,
          "ring-neutral-700": !dropping(),
          "ring-indigo-400": dropping(),
        }}
        onDragOver={(event: DragEvent) => {
          event.preventDefault();
          setDropping(true);
        }}
        onDragLeave={() => {
          setDropping(false);
        }}
        onDrop={(event: DragEvent) => {
          event.preventDefault();
          setDropping(false);
          void uploads.absorb([...(event.dataTransfer?.files ?? [])]);
        }}
      >
        <Show when={pending() !== undefined || tiles().length > 0}>
          <div class="flex flex-wrap items-center gap-2">
            <Show when={pending()}>
              {(review) => (
                <span class="flex items-center gap-1 rounded-full bg-indigo-500/10 py-1 pr-1 pl-2.5 text-sm text-indigo-200 ring-1 ring-indigo-400/40">
                  <button
                    type="button"
                    aria-label="Read the review"
                    title="Read the review"
                    class="flex items-center gap-1.5 hover:text-indigo-100"
                    onMouseDown={keepFocus}
                    onClick={() => {
                      review().open();
                    }}
                  >
                    <span
                      class="i-griddy-icons:chat-bubble-dots size-4 shrink-0"
                      aria-hidden="true"
                    />
                    {comments(review().count)}
                  </button>
                  <button
                    type="button"
                    aria-label="Discard the review"
                    title="Discard the review"
                    class="flex items-center justify-center rounded-full p-1 hover:text-indigo-100"
                    onMouseDown={keepFocus}
                    onClick={() => {
                      review().discard();
                    }}
                  >
                    <span
                      class="i-griddy-icons:close size-3.5"
                      aria-hidden="true"
                    />
                  </button>
                </span>
              )}
            </Show>
            <Attachments files={tiles()} variant="compact" />
          </div>
        </Show>

        <textarea
          ref={(element: HTMLTextAreaElement) => {
            input = element;
          }}
          rows={1}
          placeholder="Type your message here"
          aria-label="Message"
          disabled={held() !== undefined}
          enterkeyhint={keyboard() ? "send" : "enter"}
          class="max-h-50 w-full resize-none bg-transparent outline-none [field-sizing:content] placeholder:text-neutral-500"
          onInput={track}
          onClick={track}
          onKeyUp={track}
          onPaste={(event: ClipboardEvent) => {
            const files = [...(event.clipboardData?.files ?? [])];
            if (files.length > 0) {
              event.preventDefault();
              void uploads.absorb(files);
            }
          }}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.isComposing) {
              return;
            }
            if (navigation.onKeyDown(event)) {
              return;
            }
            if (event.key === "Tab" && event.shiftKey) {
              event.preventDefault();
              void props.store.cycleThinking();
              return;
            }
            if (event.key === "Escape" && props.store.isStoppable()) {
              event.preventDefault();
              void stop();
              return;
            }
            if (event.key === "Enter" && sends(event, keyboard())) {
              event.preventDefault();
              void submit();
            }
          }}
        />

        <div class="flex flex-wrap items-end gap-2">
          <input
            ref={(element: HTMLInputElement) => {
              chooser = element;
            }}
            type="file"
            multiple
            class="hidden"
            aria-hidden="true"
            tabindex={-1}
            onChange={(event: Event) => {
              const picked = [
                ...((event.target as HTMLInputElement).files ?? []),
              ];
              // Clear it, or choosing the same file twice fires no second event.
              chooser.value = "";
              void uploads.absorb(picked);
            }}
          />
          <button
            type="button"
            aria-label="Attach files"
            title="Attach files"
            class={`${PILL} size-8 shrink-0`}
            onMouseDown={keepFocus}
            onClick={() => {
              chooser.click();
            }}
          >
            <span class="i-griddy-icons:attachment size-4" aria-hidden="true" />
          </button>
          <Show when={props.store.state.model}>
            <button
              type="button"
              aria-haspopup="dialog"
              title={
                ownSubagents()
                  ? "Model and effort · subagents differ"
                  : "Model and effort"
              }
              class={`${PILL} min-w-0 px-3 py-1.5 text-sm`}
              onClick={() => {
                setChoosing(true);
              }}
            >
              <span
                class="i-griddy-icons:robot size-4 shrink-0"
                aria-hidden="true"
              />
              <span class="max-w-40 truncate">
                {props.store.state.modelLabel}
              </span>
              <span class="shrink-0">({props.store.state.thinking})</span>
              <Show when={ownSubagents()}>
                <span class="shrink-0 text-neutral-500" aria-hidden="true">
                  *
                </span>
              </Show>
            </button>
          </Show>
          <ModelModal
            open={choosing()}
            onClose={() => {
              setChoosing(false);
            }}
            store={props.store}
          />

          <div class="flex-1" />

          <button
            type="button"
            disabled={held() !== undefined}
            aria-label={
              stops() ? "Stop" : props.store.isBusy() ? "Steer" : "Send"
            }
            class={`flex items-center justify-center rounded-full p-2 hover:ring-1 disabled:opacity-40 ${
              stops()
                ? "bg-rose-500 text-rose-50 ring-rose-300 active:bg-rose-500/80"
                : "bg-indigo-500 text-indigo-50 ring-indigo-300 active:bg-indigo-500/80"
            }`}
            onMouseDown={keepFocus}
            onClick={() => {
              if (stops()) {
                void stop();
                return;
              }
              void submit();
            }}
          >
            <span
              class={`size-5 ${
                stops()
                  ? "i-griddy-icons:stop-filled"
                  : "i-griddy-icons:send-alt-02-filled"
              }`}
            />
          </button>
        </div>

        <Show when={held()}>
          {(notice) => (
            <div
              role="status"
              class="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-lg bg-neutral-850/90 px-4 text-center text-sm"
            >
              <p class="text-neutral-100">{notice()}</p>
              <p class="text-neutral-400">
                Its replies land here a message at a time, not a word at a time.
              </p>
            </div>
          )}
        </Show>
      </div>

      <Combobox
        open={open()}
        anchor={() => card}
        match
        items={items()}
        activeIndex={navigation.activeIndex()}
        onActivate={navigation.setActiveIndex}
        onSelect={commit}
      />
    </div>
  );
}
