const KEY = Symbol.for("pim.notes-line");

type State = {
  count: number;
  requestRender?: () => void;
  onToggle?: () => void;
};

/**
 * Cross-module bridge between the notes extension and the footer editor:
 * carries the note count for the footer icon plus the click-to-toggle
 * callback. Same globalThis pattern as JournalLine — pi can instantiate
 * extensions more than once, so module-local state is unreliable.
 */
export class NotesLine {
  private static state(): State {
    const g = globalThis as Record<symbol, State | undefined>;
    g[KEY] ??= { count: 0 };
    return g[KEY];
  }

  public static setCount(count: number): void {
    const s = this.state();
    if (s.count === count) {
      return;
    }
    s.count = count;
    this.repaint();
  }

  public static count(): number {
    return this.state().count;
  }

  public static toggle(): void {
    this.state().onToggle?.();
  }

  public static setOnToggle(onToggle: (() => void) | undefined): void {
    this.state().onToggle = onToggle;
  }

  public static setRenderTrigger(requestRender: () => void): void {
    this.state().requestRender = requestRender;
  }

  private static repaint(): void {
    try {
      this.state().requestRender?.();
    } catch {
      // Repaint misses are harmless.
    }
  }

  public static resetForTests(): void {
    (globalThis as Record<symbol, State | undefined>)[KEY] = undefined;
  }
}
