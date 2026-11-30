import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import net from "node:net";

// Herdr's pi integration (herdr-agent-state.ts) drives the sidebar working /
// idle icon from agent_start and agent_settled. Compaction settles the agent
// loop while it runs, so the icon flips to "idle" even though the session is
// actively compacting — and will usually resume the turn right after. This
// extension bridges the gap: it reports "working" while compaction is in
// flight and re-evaluates the correct state when it ends. herdr applies the
// newest report per pane, so these corrections win over the integration's
// premature idle.

export type CompactionOutcome =
  | { readonly kind: "finished"; readonly willRetry: boolean }
  | { readonly kind: "failed" }
  | { readonly kind: "none" };

// The state to report after compaction ends. When the compacted turn is
// retried (or the agent is simply still busy) the pane stays "working";
// otherwise the integration's idle report was correct after all.
export function stateAfterCompaction(
  outcome: CompactionOutcome,
  isIdle: boolean
): "working" | "idle" {
  if (outcome.kind === "finished" && outcome.willRetry) {
    return "working";
  }
  return isIdle ? "idle" : "working";
}

type HerdrEnv = {
  readonly socketEndpoint: string;
  readonly paneId: string;
};

function readHerdrEnv(
  env: NodeJS.ProcessEnv = process.env
): HerdrEnv | undefined {
  const socketPath = env.HERDR_SOCKET_PATH;
  const paneId = env.HERDR_PANE_ID;
  if (env.HERDR_ENV !== "1" || !socketPath || !paneId) {
    return undefined;
  }
  const socketEndpoint =
    process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
  return { socketEndpoint, paneId };
}

function sendRequestAttempt(
  socketEndpoint: string,
  request: unknown,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const socket = net.createConnection(socketEndpoint);
    const finish = (delivered: boolean): void => {
      if (done) {
        return;
      }
      done = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      socket.destroy();
      resolve(delivered);
    };
    socket.on("error", () => finish(false));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", () => finish(true));
    socket.on("end", () => finish(false));
    timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref?.();
  });
}

async function sendRequest(
  socketEndpoint: string,
  request: unknown
): Promise<void> {
  if (await sendRequestAttempt(socketEndpoint, request, 500)) {
    return;
  }
  await sendRequestAttempt(socketEndpoint, request, 1500);
}

export default function herdrCompactionState(pi: ExtensionAPI): void {
  const herdr = readHerdrEnv();
  if (!herdr) {
    return;
  }

  const report = (state: "working" | "idle", message?: string): void => {
    void sendRequest(herdr.socketEndpoint, {
      id: `hd-agent:compaction:${Date.now()}:${Math.random()
        .toString(36)
        .slice(2)}`,
      method: "pane.report_agent",
      params: {
        pane_id: herdr.paneId,
        source: "hd-agent:compaction",
        agent: "pi",
        state,
        message,
        seq: Date.now() * 1000 + 999,
      },
    });
  };

  let compacting = false;

  const settle = (outcome: CompactionOutcome, ctx: ExtensionContext): void => {
    if (!compacting) {
      return;
    }
    compacting = false;
    report(stateAfterCompaction(outcome, ctx.isIdle()));
  };

  pi.on("session_before_compact", (_event, ctx) => {
    if (ctx.mode !== "tui") {
      return;
    }
    compacting = true;
    report("working", "compacting");
  });

  pi.on("session_compact", (event, ctx) => {
    settle({ kind: "finished", willRetry: event.willRetry }, ctx);
  });

  pi.on("session_compact_failed", (_event, ctx) => {
    settle({ kind: "failed" }, ctx);
  });
}
