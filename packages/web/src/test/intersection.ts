export function fakeIntersection() {
  const real = globalThis.IntersectionObserver;
  const observers: Observer[] = [];
  class Observer {
    public row: Element | undefined;
    public disconnected = false;

    public constructor(
      private readonly callback: (
        entries: readonly Pick<IntersectionObserverEntry, "isIntersecting">[]
      ) => void,
      public readonly options: IntersectionObserverInit
    ) {
      observers.push(this);
    }

    public observe(row: Element): void {
      this.row = row;
    }

    public disconnect(): void {
      this.disconnected = true;
    }

    public report(isIntersecting: boolean): void {
      this.callback([{ isIntersecting }]);
    }
  }
  globalThis.IntersectionObserver =
    Observer as unknown as typeof IntersectionObserver;
  return {
    observers,
    restore: () => {
      globalThis.IntersectionObserver = real;
    },
  };
}
