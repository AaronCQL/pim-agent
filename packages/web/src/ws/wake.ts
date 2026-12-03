export function watchWake(onWake: (online: boolean) => void): () => void {
  const view = globalThis.document as Document | undefined;
  if (view === undefined) {
    return () => undefined;
  }
  const shown = (): void => {
    if (view.visibilityState === "visible") {
      onWake(false);
    }
  };
  const back = (): void => {
    onWake(false);
  };
  const online = (): void => {
    onWake(true);
  };
  view.addEventListener("visibilitychange", shown);
  view.addEventListener("resume", back);
  globalThis.addEventListener("pageshow", back);
  globalThis.addEventListener("focus", shown);
  globalThis.addEventListener("online", online);
  return () => {
    view.removeEventListener("visibilitychange", shown);
    view.removeEventListener("resume", back);
    globalThis.removeEventListener("pageshow", back);
    globalThis.removeEventListener("focus", shown);
    globalThis.removeEventListener("online", online);
  };
}
