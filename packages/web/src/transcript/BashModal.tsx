import { createMemo, createSignal, onCleanup, Show } from "solid-js";

import { Format } from "#core/shared/Format";

import type { SessionStore } from "../session/SessionStore";
import { Modal } from "../ui/Modal";
import { createBottomPin } from "../ui/scroll";
import { Spinner } from "../ui/Spinner";
import { Blocks, Body } from "../view/Blocks";
import { buildRows, type ToolRow } from "./rows";

// CSI (colours, cursor moves) and OSC (titles, links) sequences.
// oxlint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/gu;

/** What a terminal would leave on screen: no escape codes, and a carriage return overwrites its line. */
export function screenText(raw: string): string {
  return raw
    .replace(ESCAPES, "")
    .split("\n")
    .map((line) =>
      line.includes("\r")
        ? (line.split("\r").findLast((part) => part !== "") ?? "")
        : line
    )
    .join("\n");
}

/** A bash job's output, streamed from its logs while it runs. */
export function BashModal(props: { readonly store: SessionStore }) {
  const watched = () => props.store.state.bash;
  const pin = createBottomPin();
  const [now, setNow] = createSignal(Date.now());
  const clock = setInterval(() => {
    setNow(Date.now());
  }, 1000);
  onCleanup(() => {
    clearInterval(clock);
  });

  const rows = createMemo(() =>
    buildRows(props.store.state.durable).rows.filter(
      (row): row is ToolRow =>
        row.kind === "tool" && row.bashJob === watched()?.jobId
    )
  );
  // The result row once it lands, else the started row.
  const row = createMemo(() => rows().at(-1));
  const job = createMemo(() =>
    props.store.state.jobs.find(
      (one) => one.kind === "bash" && one.id === watched()?.jobId
    )
  );
  const reported = createMemo(() => row()?.view.body ?? []);
  const stdout = createMemo(() => screenText(watched()?.stdout ?? ""));
  const stderr = createMemo(() => screenText(watched()?.stderr ?? ""));

  return (
    <Modal
      open={watched() !== undefined}
      label="Bash"
      onClose={() => {
        props.store.unwatchBash();
      }}
      header={
        <div class="flex min-w-0 items-center gap-2 text-sm leading-[--line]">
          <Show
            when={job()}
            fallback={
              <>
                <span
                  role="img"
                  aria-label={row()?.isError ? "failed" : "done"}
                  class={{
                    "size-3 shrink-0": true,
                    "i-lucide-check text-emerald-400": !row()?.isError,
                    "i-lucide-circle-alert text-rose-400":
                      row()?.isError === true,
                  }}
                />
                <span class="min-w-0 flex-1 truncate">
                  <Show when={row()?.view.title} fallback="Bash">
                    {(title) => <Blocks blocks={title()} />}
                  </Show>
                </span>
              </>
            }
          >
            {(active) => (
              <>
                <span class="inline-flex" role="img" aria-label="Running">
                  <Spinner />
                </span>
                <span class="shrink-0 font-bold">{active().handle}</span>
                <code class="min-w-0 flex-1 truncate text-neutral-400">
                  {active().title}
                </code>
                <span class="shrink-0 tabular-nums text-neutral-400">
                  {Format.formatElapsed(now() - active().startedAt)}
                </span>
              </>
            )}
          </Show>
        </div>
      }
    >
      <div
        ref={pin.ref}
        class={{
          "flex min-h-0 flex-1 flex-col-reverse overflow-y-auto": true,
          "[overflow-anchor:none]": pin.pinned(),
        }}
      >
        <div class="mx-auto min-h-full w-full max-w-5xl flex-none p-3 text-sm leading-[--line]">
          <Show
            when={!watched()?.gone}
            fallback={
              <>
                <p class="mb-[--line] text-neutral-400">
                  {reported().length > 0
                    ? "The job's logs are gone; this is what it reported."
                    : "The job's logs are gone."}
                </p>
                <Body blocks={reported()} />
              </>
            }
          >
            <Show when={watched()?.trimmed}>
              <p class="text-neutral-400">Earlier output is only in the log.</p>
            </Show>
            <Show
              when={stdout() !== "" || stderr() !== ""}
              fallback={
                <p class="text-neutral-400">
                  {job() ? "No output yet." : "No output."}
                </p>
              }
            >
              <pre class="whitespace-pre-wrap break-words">{stdout()}</pre>
              <Show when={stderr() !== ""}>
                <p class="mt-[--line] font-bold text-neutral-400">stderr</p>
                <pre class="whitespace-pre-wrap break-words">{stderr()}</pre>
              </Show>
            </Show>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
