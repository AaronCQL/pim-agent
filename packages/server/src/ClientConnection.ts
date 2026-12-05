import type { ServerWebSocket } from "bun";

import {
  isDurableEvent,
  type ServerEvent,
  type StreamEvent,
} from "#protocol/ServerEvent";
import type { BashJobLogs } from "#core/extensions/bash/BashJob";
import { BashWatch } from "./BashWatch";
import type { SessionProjection } from "./SessionProjection";

export type AttachableStream = {
  readonly subscribe: (listener: (event: ServerEvent) => void) => () => void;
  readonly replay: (fromSeq: number) => Promise<readonly StreamEvent[]>;
  readonly sessionId: string;
};

type SubagentWatch = {
  readonly stream: AttachableStream;
  readonly callId: string;
  readonly watchId: string;
  projection?: SessionProjection;
  cursor?: number;
  start: number | undefined;
};

type BashJobWatch = {
  readonly jobId: string;
  tail: BashWatch | undefined;
};

/** Buffered bytes before pausing; also the target bytes per batch. */
const HIGH_WATER_MARK = 1 << 20;
const OUTBOX_LIMIT = 8 << 20;

/** Serialized once per event, shared across connections. */
const FRAMES = new WeakMap<object, string>();

function frame(event: object): string {
  const cached = FRAMES.get(event);
  if (cached !== undefined) {
    return cached;
  }
  const text = JSON.stringify(event);
  FRAMES.set(event, text);
  return text;
}

type BatchHeader =
  | { readonly type: "replay" }
  | Pick<
      Extract<ServerEvent, { type: "subagent_events" }>,
      "type" | "callId" | "watchId"
    >;

function batchPrefix(header: BatchHeader, start?: number): string {
  return `${JSON.stringify({ ...header, start }).slice(0, -1)},"events":[`;
}

function* batches(
  header: BatchHeader,
  events: Iterable<StreamEvent>,
  start?: number
) {
  const prefix = batchPrefix(header);
  const overhead = Buffer.byteLength(prefix) + 2;
  let opening = start === undefined ? prefix : batchPrefix(header, start);
  let bytes = opening === prefix ? overhead : Buffer.byteLength(opening) + 2;
  let parts: string[] = [];
  let seq: number | undefined;
  for (const event of events) {
    const text = frame(event);
    const size = Buffer.byteLength(text);
    const durable = isDurableEvent(event);
    if (durable && parts.length > 0 && bytes + 1 + size > HIGH_WATER_MARK) {
      yield { payload: `${opening}${parts.join(",")}]}`, seq };
      opening = prefix;
      bytes = overhead;
      parts = [];
      seq = undefined;
    }
    bytes += (parts.length > 0 ? 1 : 0) + size;
    parts.push(text);
    if (durable) {
      seq = event.seq;
    }
  }
  if (parts.length > 0) {
    yield { payload: `${opening}${parts.join(",")}]}`, seq };
  }
}

function* afterCursor(events: readonly StreamEvent[], cursor: number) {
  for (const event of events) {
    if (isDurableEvent(event)) {
      if (event.seq <= cursor) {
        continue;
      }
      cursor = event.seq;
    }
    yield event;
  }
}

/** One WebSocket client, attached to at most one session. A lagging client is paused and resynced on `drain`. */
export class ClientConnection {
  private readonly ws: ServerWebSocket<undefined>;
  private stream: AttachableStream | undefined;
  private unsubscribe: (() => void) | undefined;
  private gate: ServerEvent[] | undefined;
  private readonly outbox: string[] = [];
  private outboxBytes = 0;
  private paused = false;
  private needsSync = false;
  private cursor = 0;
  private closed = false;
  private reading = true;
  private watch: SubagentWatch | undefined;
  private bash: BashJobWatch | undefined;

  public constructor(ws: ServerWebSocket<undefined>) {
    this.ws = ws;
  }

  public get sessionId(): string | undefined {
    return this.stream?.sessionId;
  }

  public get attentive(): boolean {
    return this.reading;
  }

  /** The attach cursor (possibly a cut) or the latest durable `seq` sent after it. */
  public get seq(): number {
    return this.cursor;
  }

  public get watchedCallId(): string | undefined {
    return this.watch?.callId;
  }

  public watchedProjection(
    stream: AttachableStream,
    callId: string
  ): SessionProjection | undefined {
    const watch = this.watch;
    return watch?.stream === stream &&
      watch.callId === callId &&
      watch.cursor !== undefined
      ? watch.projection
      : undefined;
  }

  public attach(
    stream: AttachableStream,
    fromSeq: number,
    replayed: readonly StreamEvent[],
    attentive = true
  ): void {
    if (this.closed) {
      return;
    }
    this.detach();
    this.stream = stream;
    this.cursor = fromSeq;
    this.reading = attentive;
    this.unsubscribe = stream.subscribe((event) => {
      this.onStreamEvent(event);
    });
    this.writeBatch(replayed);
  }

  public setAttentive(attentive: boolean): void {
    this.reading = attentive;
  }

  /** At most one watch at a time. */
  public async watchSubagent(
    callId: string,
    watchId: string,
    fromSeq: number,
    open: () => SessionProjection | Promise<SessionProjection>
  ): Promise<boolean> {
    const stream = this.stream;
    if (!stream) {
      return false;
    }
    const watch: SubagentWatch = { stream, callId, watchId, start: undefined };
    this.stopBash();
    this.watch = watch;
    try {
      const projection = await open();
      if (this.watch !== watch) {
        return false;
      }
      watch.projection = projection;
      await projection.drain();
      if (this.watch !== watch) {
        return false;
      }
      watch.start = fromSeq === 0 ? projection.cutBefore(Infinity) : undefined;
      watch.cursor = watch.start ?? fromSeq;
      this.flushWatch();
      return true;
    } catch (err) {
      if (this.watch !== watch) {
        return false;
      }
      this.watch = undefined;
      throw err;
    }
  }

  /** Closes the current watch if its call id matches. */
  public unwatchSubagent(callId: string): void {
    if (this.watch?.callId === callId) {
      this.watch = undefined;
    }
  }

  /** Replaces any watch, subagent or bash. False when another watch replaced it while it opened. */
  public async watchBash(
    jobId: string,
    watchId: string,
    logs: BashJobLogs
  ): Promise<boolean> {
    this.watch = undefined;
    this.stopBash();
    const watch: BashJobWatch = { jobId, tail: undefined };
    this.bash = watch;
    let tail: BashWatch;
    try {
      tail = await BashWatch.start(
        logs,
        (output) => {
          if (this.bash === watch) {
            this.send({ type: "bash_output", jobId, watchId, ...output });
          }
        },
        () => this.bash === watch && !this.paused && !this.closed
      );
    } catch (err) {
      if (this.bash === watch) {
        this.bash = undefined;
      }
      throw err;
    }
    if (this.bash !== watch) {
      tail.stop();
      return false;
    }
    watch.tail = tail;
    return true;
  }

  /** Closes the bash watch if its job id matches. */
  public unwatchBash(jobId: string): void {
    if (this.bash?.jobId === jobId) {
      this.stopBash();
    }
  }

  private stopBash(): void {
    this.bash?.tail?.stop();
    this.bash = undefined;
  }

  /** For events outside the stream, e.g. command responses. */
  public send(event: ServerEvent): void {
    if (this.closed) {
      return;
    }
    const payload = frame(event);
    if (!this.deliver(payload)) {
      this.outboxBytes += Buffer.byteLength(payload);
      if (this.outboxBytes > OUTBOX_LIMIT) {
        this.terminate();
      } else {
        this.outbox.push(payload);
      }
    }
  }

  public onDrain(): void {
    if (this.closed || !this.paused) {
      return;
    }
    this.paused = false;
    let sent = 0;
    for (const payload of this.outbox) {
      if (!this.deliver(payload)) {
        break;
      }
      sent += 1;
      this.outboxBytes -= Buffer.byteLength(payload);
    }
    this.outbox.splice(0, sent);
    if (this.paused) {
      return;
    }
    if (this.needsSync) {
      void this.sync();
    }
    this.flushWatch();
  }

  public detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.stream = undefined;
    this.gate = undefined;
    this.needsSync = false;
    this.watch = undefined;
    this.stopBash();
  }

  public close(): void {
    this.closed = true;
    this.outbox.length = 0;
    this.outboxBytes = 0;
    this.detach();
  }

  private terminate(): void {
    this.close();
    this.ws.terminate();
  }

  // Queue live events during replay, then keep only durable ones (ephemeral state is in the snapshot).
  private async sync(): Promise<void> {
    const stream = this.stream;
    if (!stream || this.closed || this.gate) {
      return;
    }
    this.needsSync = this.paused;
    if (this.paused) {
      return;
    }
    const gate: ServerEvent[] = [];
    this.gate = gate;
    let replayed: readonly StreamEvent[];
    try {
      replayed = await stream.replay(this.cursor);
    } catch {
      if (this.gate === gate) {
        this.terminate();
      }
      return;
    }
    if (this.gate !== gate) {
      return;
    }
    this.gate = undefined;
    const firstEphemeral = replayed.findIndex(
      (event) => !isDurableEvent(event)
    );
    const end = firstEphemeral < 0 ? replayed.length : firstEphemeral;
    this.writeBatch([
      ...replayed.slice(0, end),
      ...gate.filter(isDurableEvent),
      ...replayed.slice(end),
    ]);
  }

  private onStreamEvent(event: ServerEvent): void {
    if (this.touchesWatch(event)) {
      void this.pumpWatch();
    }
    if (this.paused && !this.gate) {
      this.needsSync = true;
      return;
    }
    // Unwrap so the durable filter can see inside.
    if (event.type === "replay") {
      if (this.gate) {
        for (const inner of event.events) {
          this.gate.push(inner);
        }
        return;
      }
      this.writeBatch(event.events);
      return;
    }
    if (this.gate) {
      this.gate.push(event);
      return;
    }
    this.write(event);
  }

  private writeBatch(events: readonly StreamEvent[]): void {
    for (const batch of batches(
      { type: "replay" },
      afterCursor(events, this.cursor)
    )) {
      if (!this.deliver(batch.payload)) {
        this.needsSync = true;
        break;
      }
      this.cursor = batch.seq ?? this.cursor;
    }
  }

  private touchesWatch(event: ServerEvent): boolean {
    const callId = this.watch?.callId;
    if (callId === undefined) {
      return false;
    }
    switch (event.type) {
      case "tool_update":
      case "tool_end":
      case "tool_result":
        return event.callId === callId;
      case "jobs":
        return true;
      case "subagent_result":
        return event.jobId === callId;
      case "replay":
        return event.events.some((inner) => this.touchesWatch(inner));
      default:
        return false;
    }
  }

  private async pumpWatch(): Promise<void> {
    const watch = this.watch;
    if (!watch?.projection || this.closed) {
      return;
    }
    await watch.projection.drain();
    // The watch can be closed or replaced during the read.
    if (this.watch !== watch) {
      return;
    }
    this.flushWatch();
  }

  private flushWatch(): void {
    const watch = this.watch;
    if (
      !watch?.projection ||
      watch.cursor === undefined ||
      this.closed ||
      this.paused
    ) {
      return;
    }
    const header = {
      type: "subagent_events" as const,
      callId: watch.callId,
      watchId: watch.watchId,
    };
    for (const batch of batches(
      header,
      watch.projection.since(watch.cursor),
      watch.start
    )) {
      if (!this.deliver(batch.payload)) {
        break;
      }
      watch.cursor = batch.seq ?? watch.cursor;
      watch.start = undefined;
    }
  }

  private deliver(payload: string): boolean {
    if (this.closed || this.paused) {
      return false;
    }
    const status = this.ws.send(payload, true);
    if (status === 0) {
      this.paused = true;
      return false;
    }
    if (this.ws.getBufferedAmount() > HIGH_WATER_MARK) {
      this.paused = true;
    }
    return true;
  }

  private write(event: ServerEvent): void {
    if (this.closed || this.paused) {
      return;
    }
    const durable = isDurableEvent(event);
    if (durable && event.seq <= this.cursor) {
      return;
    }
    if (!this.deliver(frame(event))) {
      this.needsSync = true;
    } else if (durable) {
      this.cursor = event.seq;
    }
  }
}
