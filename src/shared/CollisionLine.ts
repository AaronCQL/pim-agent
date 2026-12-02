// Cross-instance collision state. Follows the bridge pattern because pi
// double-instantiates extensions in dev: per-instance state is unreliable,
// everything mutable lives here keyed on globalThis.

type CollisionState = {
  collisions: readonly string[];
  renderTrigger: (() => void) | null;
};

const KEY = Symbol.for("pim.collisionLine");

function state(): CollisionState {
  const g = globalThis as Record<symbol, CollisionState | undefined>;
  g[KEY] ??= { collisions: [], renderTrigger: null };
  return g[KEY]!;
}

export class CollisionLine {
  /** Replace the active collision list (file paths other sessions touch). */
  public static setCollisions(collisions: readonly string[]): void {
    const current = state().collisions;
    const same =
      current.length === collisions.length &&
      current.every((c, i) => c === collisions[i]);
    if (same) {
      return;
    }
    state().collisions = [...collisions];
    state().renderTrigger?.();
  }

  public static count(): number {
    return state().collisions.length;
  }

  public static collisions(): readonly string[] {
    return state().collisions;
  }

  public static setRenderTrigger(trigger: (() => void) | null): void {
    state().renderTrigger = trigger;
  }

  public static resetForTests(): void {
    state().collisions = [];
    state().renderTrigger = null;
  }
}
