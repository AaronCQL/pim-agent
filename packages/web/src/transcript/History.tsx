import { createEffect, createSignal, Show } from "solid-js";

import { Spinner } from "../ui/Spinner";

type HistoryProps = {
  readonly attachment: symbol | undefined;
  readonly start: number | undefined;
  readonly scroller: () => HTMLElement | undefined;
  readonly loadOlder: () => Promise<void>;
};

export function History(props: HistoryProps) {
  return (
    <Show when={(props.start ?? 0) > 0 && props.attachment} keyed>
      <Sentinel {...props} />
    </Show>
  );
}

function Sentinel(props: HistoryProps) {
  const [failedAt, setFailedAt] = createSignal<number>();
  const failed = () => props.start !== undefined && failedAt() === props.start;
  let row: HTMLDivElement | undefined;

  async function load(): Promise<void> {
    const start = props.start;
    try {
      await props.loadOlder();
    } catch {
      setFailedAt(start);
    }
  }

  createEffect(
    () => ({ start: props.start, failed: failed() }),
    ({ failed }) => {
      const root = props.scroller();
      if (failed || !root || !row) {
        return;
      }
      let active = true;
      const observer = new IntersectionObserver(
        (entries) => {
          if (active && entries.some((entry) => entry.isIntersecting)) {
            void load();
          }
        },
        { root, rootMargin: `${root.clientHeight}px 0px 0px` }
      );
      observer.observe(row);
      return () => {
        active = false;
        observer.disconnect();
      };
    }
  );
  return (
    <div
      ref={(element: HTMLDivElement) => {
        row = element;
      }}
      class="flex items-center justify-center gap-2 text-xs text-neutral-400 [overflow-anchor:none]"
    >
      <Show
        when={failed()}
        fallback={
          <>
            <Spinner />
            Loading earlier messages
          </>
        }
      >
        <span>
          Couldn't load earlier messages <span aria-hidden="true">·</span>
        </span>
        <button
          type="button"
          class="text-neutral-200 underline underline-offset-2 hover:text-white"
          onClick={() => {
            void load();
          }}
        >
          Retry
        </button>
      </Show>
    </div>
  );
}
