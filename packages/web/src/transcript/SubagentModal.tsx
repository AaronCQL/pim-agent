import { createMemo, createSignal, onCleanup, Show } from "solid-js";

import { JobLine } from "#core/jobs/JobLine";
import { Format } from "#core/shared/Format";

import type { SessionStore } from "../session/SessionStore";
import { Collapsible } from "../ui/Collapsible";
import { Modal } from "../ui/Modal";
import { createBottomPin } from "../ui/scroll";
import { Spinner } from "../ui/Spinner";
import { Body, SpanText } from "../view/Blocks";
import { History } from "./History";
import { buildRows, extendRows, type ToolRow } from "./rows";
import { Transcript } from "./Transcript";

export function SubagentModal(props: { readonly store: SessionStore }) {
  const watched = () => props.store.state.subagent;
  const durable = createMemo(() => buildRows(props.store.state.durable));
  const pin = createBottomPin();
  const [now, setNow] = createSignal(Date.now());
  const clock = setInterval(() => {
    setNow(Date.now());
  }, 1000);
  onCleanup(() => {
    clearInterval(clock);
  });

  const row = createMemo((): ToolRow | undefined => {
    const callId = watched()?.callId;
    if (callId === undefined) {
      return undefined;
    }
    return extendRows(durable(), [], props.store.state.live).findLast(
      (candidate): candidate is ToolRow =>
        candidate.kind === "tool" && candidate.child === callId
    );
  });
  const job = createMemo(() =>
    props.store.state.jobs.find(
      (one) => one.kind === "subagent" && one.id === watched()?.callId
    )
  );
  const running = createMemo(
    () => row()?.isPartial === true || job() !== undefined
  );
  const commands = () => job()?.background ?? [];

  return (
    <Modal
      open={watched() !== undefined}
      label="Subagent"
      onClose={() => {
        props.store.unwatch();
      }}
      header={
        <div class="flex min-w-0 items-center gap-2 text-sm leading-[--line]">
          <Show
            when={running()}
            fallback={
              <span
                role="img"
                aria-label={
                  row()?.state ?? (row()?.isError ? "failed" : "done")
                }
                class={{
                  "size-3 shrink-0": true,
                  "i-lucide-check text-emerald-400": !row()?.isError,
                  "i-lucide-circle-alert text-rose-400":
                    row()?.isError === true,
                }}
              />
            }
          >
            <span class="inline-flex" role="img" aria-label="Running">
              <Spinner />
            </span>
          </Show>
          <Show
            when={job()}
            fallback={
              <div class="min-w-0 flex-1 truncate text-neutral-400">
                <Show when={row()?.view.title} fallback="Subagent">
                  {(title) => <Body blocks={title()} />}
                </Show>
              </div>
            }
          >
            {(active) => (
              <>
                <span class="shrink-0 font-bold">{active().handle}</span>
                <span class="min-w-0 flex-1 truncate text-neutral-400">
                  <Show when={JobLine.activity(active(), now())}>
                    {(label) => (
                      <span
                        class={{
                          "mr-2": true,
                          "text-amber-400": active().waitingForReply === true,
                        }}
                      >
                        {label().charAt(0).toUpperCase() + label().slice(1)}
                      </span>
                    )}
                  </Show>
                  <Show when={JobLine.context(active())[0]}>
                    {(context) => <SpanText span={context()} />}
                  </Show>
                </span>
                <span class="shrink-0 tabular-nums text-neutral-400">
                  {Format.formatElapsed(now() - active().startedAt)}
                </span>
              </>
            )}
          </Show>
        </div>
      }
    >
      <Show when={commands().length > 0}>
        <div class="shrink-0 border-b border-neutral-700 px-3 py-1 text-sm text-neutral-350">
          <Collapsible
            summary={Format.count(commands().length, "background command")}
          >
            <pre class="max-h-[20dvh] overflow-auto py-1 whitespace-pre-wrap wrap-anywhere">
              {JobLine.background(commands(), now())}
            </pre>
          </Collapsible>
        </div>
      </Show>
      <div
        ref={pin.ref}
        class={{
          "flex min-h-0 flex-1 flex-col-reverse overflow-y-auto": true,
          "[overflow-anchor:none]": pin.pinned(),
        }}
      >
        <div class="mx-auto min-h-full w-full max-w-3xl flex-none space-y-[--line] p-3 leading-[--line]">
          <Show when={watched()}>
            {(child) => (
              <>
                <History
                  attachment={child().historyAttachment}
                  start={child().start}
                  scroller={pin.scroller}
                  loadOlder={() => props.store.loadOlder(child().callId)}
                />
                <Transcript events={child().durable} />
              </>
            )}
          </Show>
        </div>
      </div>
    </Modal>
  );
}
