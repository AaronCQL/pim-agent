// Cross-instance bridge for the queued-steering counter, same pattern as
// the other footer bridges: pi double-instantiates extensions in dev, so
// mutable state lives on globalThis.

type QueueState = {
  count: number;
  renderTrigger: (() => void) | null;
};

const KEY = Symbol.for("pim.queueLine");

function state(): QueueState {
  const g = globalThis as Record<symbol, QueueState | undefined>;
  g[KEY] ??= { count: 0, renderTrigger: null };
  return g[KEY]!;
}

export class QueueLine {
  public static increment(): void {
    state().count += 1;
    state().renderTrigger?.();
  }

  public static reset(): void {
    if (state().count === 0) {
      return;
    }
    state().count = 0;
    state().renderTrigger?.();
  }

  public static count(): number {
    return state().count;
  }

  public static setRenderTrigger(trigger: (() => void) | null): void {
    state().renderTrigger = trigger;
  }

  public static resetForTests(): void {
    (globalThis as Record<symbol, QueueState | undefined>)[KEY] = undefined;
  }
}
