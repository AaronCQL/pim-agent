import type { CommandDraft } from "#protocol/Command";
import {
  isAttachScoped,
  isDurableEvent,
  type ResponseEvent,
  type ServerEvent,
} from "#protocol/ServerEvent";

export type ConnectionStatus =
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed";

/** No `sessionId` means create a new session. */
export type AttachTarget = {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly like?: string;
};

export type WsClientOptions = {
  readonly url: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly onEvent: (event: ServerEvent) => void;
  readonly onStatus?: (status: ConnectionStatus) => void;
  /** A reconnect's attach was refused: the socket is open but attached to nothing. */
  readonly onRefused?: (response: ResponseEvent) => void;
  readonly retryMs?: number;
  readonly timeoutMs?: number;
  readonly heartbeatMs?: number;
};

type Pending = {
  readonly resolve: (response: ResponseEvent) => void;
  readonly reject: (error: Error) => void;
};

const RETRY_MS = 1000;
const TIMEOUT_MS = 3000;
const HEARTBEAT_MS = 25_000;

function unref(
  timer: ReturnType<typeof setTimeout>
): ReturnType<typeof setTimeout> {
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

export class WsClient {
  private readonly options: WsClientOptions;
  private readonly retryMs: number;
  private readonly timeoutMs: number;
  private readonly heartbeatMs: number;
  private readonly pending = new Map<string, Pending>();
  private socket: WebSocket | undefined;
  private target: AttachTarget;
  private cursor = 0;
  private nextId = 0;
  private active = false;
  private dialedAt = 0;
  private lastRecvAt = 0;
  private pingId: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private abortDial: ((error: Error) => void) | undefined;
  private attention = true;
  private settled = false;
  private state: ConnectionStatus = "closed";

  public constructor(options: WsClientOptions) {
    this.options = options;
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.target = {
      ...(options.sessionId === undefined
        ? {}
        : { sessionId: options.sessionId }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    };
  }

  public get status(): ConnectionStatus {
    return this.state;
  }

  public get sessionId(): string | undefined {
    return this.target.sessionId;
  }

  public get attentive(): boolean {
    return this.attention;
  }

  public get seq(): number {
    return this.cursor;
  }

  public get httpUrl(): string {
    return this.options.url.replace(/^ws/, "http");
  }

  public async connect(): Promise<ResponseEvent> {
    this.active = true;
    await this.openSocket();
    return await this.sendAttach();
  }

  public async attachTo(target: AttachTarget): Promise<ResponseEvent> {
    const previous = this.target;
    const cursor = this.cursor;
    this.target = target;
    this.cursor = 0;
    const live = this.socket?.readyState === WebSocket.OPEN;
    if (!live) {
      this.teardownSocket(new Error("socket closed"));
    }
    const response = live ? await this.sendAttach() : await this.connect();
    if (!response.success) {
      this.target = previous;
      this.cursor = cursor;
      this.settled = live;
    }
    return response;
  }

  public commandId(): string {
    return `web-${++this.nextId}`;
  }

  public send(
    command: CommandDraft & { readonly id?: string }
  ): Promise<ResponseEvent> {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      if (socket !== undefined && socket.readyState !== WebSocket.CONNECTING) {
        this.onSocketLost(socket);
      }
      return Promise.reject(new Error("not connected"));
    }
    const id = command.id ?? this.commandId();
    return new Promise<ResponseEvent>((resolve, reject) => {
      try {
        socket.send(JSON.stringify({ ...command, id }));
      } catch (err) {
        this.onSocketLost(socket);
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.pending.set(id, { resolve, reject });
      if (this.pending.size === 1) {
        this.armHeartbeat();
      }
    });
  }

  public setAttention(value: boolean): void {
    if (this.attention === value) {
      return;
    }
    this.attention = value;
    if (this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    void this.send({ type: "attention", value }).catch(() => undefined);
  }

  public wake(options?: { readonly force?: boolean }): void {
    if (!this.active) {
      return;
    }
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      // Past 3 heartbeats (> 60s desktop throttle) the page was frozen; redial without waiting on a ping.
      if (Date.now() - this.lastRecvAt > this.heartbeatMs * 3) {
        this.redial();
      } else {
        this.probe();
      }
      return;
    }
    if (
      socket?.readyState === WebSocket.CONNECTING &&
      !options?.force &&
      Date.now() - this.dialedAt < this.timeoutMs
    ) {
      return;
    }
    this.redial();
  }

  public close(): void {
    this.active = false;
    this.teardownSocket(new Error("client closed"));
    this.setStatus("closed");
  }

  private schedule(ms: number, fire: () => void): void {
    this.clearTimer();
    this.timer = unref(
      setTimeout(() => {
        this.timer = undefined;
        fire();
      }, ms)
    );
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private openSocket(): Promise<void> {
    this.setStatus(
      this.state === "reconnecting" ? "reconnecting" : "connecting"
    );
    const socket = new WebSocket(this.options.url);
    this.socket = socket;
    this.settled = false;
    this.pingId = undefined;
    this.dialedAt = Date.now();
    socket.addEventListener("message", (event) => {
      if (this.socket === socket) {
        this.lastRecvAt = Date.now();
        this.receive(String((event as MessageEvent).data));
      }
    });
    return new Promise<void>((resolve, reject) => {
      this.abortDial = reject;
      const end = (): void => {
        reject(new Error(`could not connect to ${this.options.url}`));
        this.onSocketLost(socket);
      };
      this.schedule(this.timeoutMs, end);
      socket.addEventListener("error", end);
      socket.addEventListener("close", end);
      socket.addEventListener("open", () => {
        if (this.socket !== socket) {
          socket.close();
          return;
        }
        this.abortDial = undefined;
        this.lastRecvAt = Date.now();
        this.armHeartbeat();
        this.setStatus("open");
        resolve();
      });
    });
  }

  private armHeartbeat(): void {
    if (
      this.socket?.readyState !== WebSocket.OPEN ||
      this.pingId !== undefined
    ) {
      return;
    }
    const delay = this.pending.size > 0 ? this.timeoutMs : this.heartbeatMs;
    this.schedule(delay, () => {
      this.probe();
    });
  }

  private probe(): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || this.pingId !== undefined) {
      return;
    }
    const id = this.commandId();
    this.pingId = id;
    this.schedule(this.timeoutMs, () => {
      if (this.pingId === id) {
        this.onSocketLost(socket);
      }
    });
    void this.send({ type: "ping", id }).catch(() => undefined);
  }

  private sendAttach(): Promise<ResponseEvent> {
    this.settled = false;
    return this.send({
      type: "attach",
      ...(this.target.sessionId === undefined
        ? {}
        : { sessionId: this.target.sessionId }),
      ...(this.target.cwd === undefined ? {} : { cwd: this.target.cwd }),
      ...(this.target.like === undefined ? {} : { like: this.target.like }),
      fromSeq: this.cursor,
      attentive: this.attention,
    });
  }

  private teardownSocket(error: Error): void {
    this.clearTimer();
    const socket = this.socket;
    const abort = this.abortDial;
    this.socket = undefined;
    this.abortDial = undefined;
    this.pingId = undefined;
    socket?.close();
    abort?.(error);
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const waiter of waiters) {
      waiter.reject(error);
    }
  }

  private onSocketLost(socket: WebSocket): void {
    if (this.socket !== socket) {
      socket.close();
      return;
    }
    this.teardownSocket(new Error("socket closed"));
    if (!this.active) {
      this.setStatus("closed");
      return;
    }
    this.setStatus("reconnecting");
    const wait = Math.max(0, this.retryMs - (Date.now() - this.dialedAt));
    this.schedule(wait, () => {
      void this.reconnect();
    });
  }

  private redial(): void {
    this.teardownSocket(new Error("socket closed"));
    this.setStatus("reconnecting");
    void this.reconnect();
  }

  private async reconnect(): Promise<void> {
    if (!this.active) {
      return;
    }
    let response: ResponseEvent;
    let attachTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.openSocket();
      const socket = this.socket;
      if (socket === undefined) {
        return;
      }
      const attach = this.sendAttach();
      attachTimer = unref(
        setTimeout(() => {
          this.onSocketLost(socket);
        }, this.timeoutMs * 4)
      );
      response = await attach;
    } catch {
      return;
    } finally {
      clearTimeout(attachTimer);
    }
    if (!response.success) {
      this.options.onRefused?.(response);
    }
  }

  private receive(raw: string): void {
    let frame: ServerEvent;
    try {
      frame = JSON.parse(raw) as ServerEvent;
    } catch {
      return;
    }
    if (frame.type === "replay") {
      for (const event of frame.events) {
        this.dispatch(event);
      }
    } else {
      this.dispatch(frame);
    }
    this.armHeartbeat();
  }

  private dispatch(event: ServerEvent): void {
    const attachScoped = isAttachScoped(event);
    if (attachScoped === undefined) {
      return;
    }
    if (event.type === "response") {
      if (event.id === this.pingId) {
        this.pingId = undefined;
      }
      const waiter = this.pending.get(event.id);
      this.pending.delete(event.id);
      waiter?.resolve(event);
      return;
    }
    if (event.type === "attached") {
      this.settled = true;
      this.target = { sessionId: event.sessionId, cwd: event.cwd };
      if (event.start > this.cursor) {
        this.cursor = event.start;
      }
    } else if (!this.settled && attachScoped) {
      return;
    }
    if (isDurableEvent(event)) {
      if (event.seq <= this.cursor) {
        return;
      }
      this.cursor = event.seq;
    }
    this.options.onEvent(event);
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.state === status) {
      return;
    }
    this.state = status;
    this.options.onStatus?.(status);
  }
}
