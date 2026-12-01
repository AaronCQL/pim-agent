const KEY = Symbol.for("pim.verify-line");

export type VerifyVerdict = "clean" | "attention" | "risk";

type State = {
  verdict: VerifyVerdict | undefined;
  requestRender?: () => void;
  onToggle?: () => void;
};

/**
 * Cross-module bridge between the verify extension and the powerline
 * editor, mirroring JournalLine: the footer shows a small verdict icon once
 * a verification report exists, and clicking it toggles the report panel.
 */
export class VerifyLine {
  private static state(): State {
    const g = globalThis as Record<symbol, State | undefined>;
    g[KEY] ??= { verdict: undefined };
    return g[KEY];
  }

  public static setVerdict(verdict: VerifyVerdict | undefined): void {
    const s = this.state();
    if (s.verdict !== verdict) {
      s.verdict = verdict;
      try {
        s.requestRender?.();
      } catch {
        // Repaint misses are harmless.
      }
    }
  }

  public static getVerdict(): VerifyVerdict | undefined {
    return this.state().verdict;
  }

  public static setRenderTrigger(requestRender: () => void): void {
    this.state().requestRender = requestRender;
  }

  public static setOnToggle(onToggle: (() => void) | undefined): void {
    this.state().onToggle = onToggle;
  }

  public static toggle(): void {
    this.state().onToggle?.();
  }

  public static resetForTests(): void {
    (globalThis as Record<symbol, State | undefined>)[KEY] = undefined;
  }
}
