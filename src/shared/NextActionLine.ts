const KEY = Symbol.for("pim.next-action");

type State = {
  options: string[];
  offeredFor: string;
  index: number;
  requestRender?: () => void;
  onSend?: (text: string) => void;
  onClearUi?: () => void;
};

/**
 * Cross-module bridge between the next-action extension and the editor.
 * Pi can instantiate an extension more than once per session (the dev
 * checkout registers the same extension through both the package entry and
 * the project-local path), so per-instance module state is unreliable —
 * one instance offers while the other receives the accept. The globalThis
 * bridge is the only truly shared memory; options and the highlight live
 * here, not in either instance.
 */
export class NextActionLine {
  private static state(): State {
    const g = globalThis as Record<symbol, State | undefined>;
    g[KEY] ??= { options: [], offeredFor: "", index: 0 };
    return g[KEY];
  }

  public static offer(options: string[], offeredFor: string): void {
    const s = this.state();
    s.options = options;
    s.offeredFor = offeredFor;
    s.index = 0;
    this.repaint();
  }

  public static clear(): void {
    const s = this.state();
    s.options = [];
    s.offeredFor = "";
    s.index = 0;
    this.repaint();
  }

  public static active(): boolean {
    return this.state().options.length > 0;
  }

  public static count(): number {
    return this.state().options.length;
  }

  public static options(): string[] {
    return this.state().options;
  }

  public static index(): number {
    return this.state().index;
  }

  public static offeredFor(): string {
    return this.state().offeredFor;
  }

  // Cycle the highlight; direction ±1 wraps around the option count.
  public static cycle(direction: 1 | -1): void {
    const s = this.state();
    if (s.options.length === 0) {
      return;
    }
    s.index = (s.index + direction + s.options.length) % s.options.length;
    this.repaint();
  }

  // Accept the highlighted option: clear the bar, then submit the text as
  // a user message. Capabilities (send/clearUi) are contributed by the
  // extension at init — pi may instantiate an extension twice, and either
  // instance's pi object drives the same underlying runtime, so the last
  // contributor is always valid. This keeps accept correct no matter which
  // instance's handlers pi happens to invoke.
  public static accept(): void {
    const s = this.state();
    const chosen = s.options[s.index];
    if (chosen === undefined) {
      return;
    }
    this.clear();
    s.onClearUi?.();
    s.onSend?.(chosen);
  }

  public static setRenderTrigger(requestRender: () => void): void {
    this.state().requestRender = requestRender;
  }

  public static setOnSend(onSend: ((text: string) => void) | undefined): void {
    this.state().onSend = onSend;
  }

  public static setOnClearUi(onClearUi: (() => void) | undefined): void {
    this.state().onClearUi = onClearUi;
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
