const KEY = Symbol.for("pim.agent-state");

export type AgentStateTone = "compact" | "verify";

type State = {
  tone: AgentStateTone | undefined;
  label: string | undefined;
  requestRender?: () => void;
};

/**
 * Cross-module bridge for transient agent states that should look distinct
 * in the footer — compaction in progress, an independent verification
 * running. Writers set/clear their own tone; the footer maps tone to color.
 * Stored on globalThis for the same reason as ActivityLine: writers and the
 * editor may resolve through different pi module copies.
 */
export class AgentState {
  private static state(): State {
    const g = globalThis as Record<symbol, State | undefined>;
    g[KEY] ??= { tone: undefined, label: undefined };
    return g[KEY];
  }

  public static set(tone: AgentStateTone, label: string): void {
    const s = this.state();
    s.tone = tone;
    s.label = label;
    this.repaint();
  }

  public static clear(tone: AgentStateTone): void {
    const s = this.state();
    // Only the current owner may clear — a stale writer finishing late must
    // not erase a newer state.
    if (s.tone === tone) {
      s.tone = undefined;
      s.label = undefined;
      this.repaint();
    }
  }

  public static get(): {
    tone: AgentStateTone | undefined;
    label: string | undefined;
  } {
    const s = this.state();
    return { tone: s.tone, label: s.label };
  }

  public static setRenderTrigger(requestRender: () => void): void {
    this.state().requestRender = requestRender;
  }

  private static repaint(): void {
    try {
      this.state().requestRender?.();
    } catch {
      // Repaint misses are harmless — the next render picks the state up.
    }
  }

  public static resetForTests(): void {
    (globalThis as Record<symbol, State | undefined>)[KEY] = undefined;
  }
}
