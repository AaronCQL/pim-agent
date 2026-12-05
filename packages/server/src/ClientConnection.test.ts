import type { ServerWebSocket } from "bun";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";

import type {
  DurableEvent,
  ServerEvent,
  StreamEvent,
} from "#protocol/ServerEvent";
import { ClientConnection, type AttachableStream } from "./ClientConnection";
import { SessionProjection } from "./SessionProjection";
import { until } from "#core/shared/fixtures/wait";

class FakeSocket {
  public readonly frames: string[] = [];
  public buffered = 0;
  public dropping = false;
  public buffering = false;
  public terminated = false;

  public terminate(): void {
    this.terminated = true;
  }

  public send(data: string): number {
    if (this.dropping) {
      return 0;
    }
    this.frames.push(data);
    if (this.buffering) {
      this.buffered += Buffer.byteLength(data);
      return -1;
    }
    return data.length;
  }

  public getBufferedAmount(): number {
    return this.buffered;
  }

  /** `subagent_events` payloads, oldest first. */
  public get watched(): ReadonlyArray<readonly ServerEvent[]> {
    return this.frames
      .map((frame) => JSON.parse(frame) as ServerEvent)
      .filter((event) => event.type === "subagent_events")
      .map((event) => event.events);
  }

  /** Frames with `replay` envelopes flattened. */
  public get events(): readonly ServerEvent[] {
    const events: ServerEvent[] = [];
    for (const frame of this.frames) {
      const event = JSON.parse(frame) as ServerEvent;
      events.push(...(event.type === "replay" ? event.events : [event]));
    }
    return events;
  }

  public get seqs(): readonly number[] {
    return this.events.flatMap((event) => ("seq" in event ? [event.seq] : []));
  }
}

class FakeStream implements AttachableStream {
  public readonly durable: DurableEvent[] = [];
  private readonly listeners = new Set<(event: ServerEvent) => void>();

  public constructor(public readonly sessionId = "fake") {}

  public subscribe = (listener: (event: ServerEvent) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Snapshots the tail before yielding, like a projection reading a file. */
  public replay = async (fromSeq: number): Promise<readonly StreamEvent[]> => {
    const replayed = this.snapshot(fromSeq);
    await Bun.sleep(0);
    return replayed;
  };

  public attachTo(connection: ClientConnection, fromSeq = 0): void {
    connection.attach(this, fromSeq, this.snapshot(fromSeq));
  }

  private snapshot(fromSeq: number): readonly StreamEvent[] {
    return [
      ...this.durable.filter((event) => event.seq > fromSeq),
      { type: "session_state", ...STATE },
    ];
  }

  public append(seq: number, text?: string): DurableEvent {
    const event = this.record(seq, text);
    for (const listener of this.listeners) {
      listener(event);
    }
    return event;
  }

  /** Several events in one `replay` frame, as a session drain emits. */
  public drain(...seqs: readonly number[]): void {
    this.emit({ type: "replay", events: seqs.map((seq) => this.record(seq)) });
  }

  public emit(event: ServerEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private record(seq: number, text = `line ${seq}`): DurableEvent {
    const event: DurableEvent = {
      seq,
      type: "message",
      messageId: `m${seq}`,
      role: "user",
      text,
      timestamp: seq * 1000,
    };
    this.durable.push(event);
    return event;
  }

  public toolUpdate(callId: string): void {
    for (const listener of this.listeners) {
      listener({ type: "tool_update", callId, view: { title: [] } });
    }
  }

  public jobs(...ids: readonly string[]): void {
    const jobs = ids.map((id, at) => ({
      id,
      kind: "subagent" as const,
      handle: `j${at + 1}`,
      title: "find every call site",
      startedAt: 0,
      turns: 1,
      cost: 0,
    }));
    for (const listener of this.listeners) {
      listener({ type: "jobs", jobs });
    }
  }

  public ephemeral(): void {
    for (const listener of this.listeners) {
      listener({ type: "text_delta", messageId: "live", delta: "x" });
    }
  }
}

const STATE = {
  cwd: "/tmp",
  model: "test/echo",
  thinking: "medium",
  cost: 0,
  status: "idle" as const,
  writable: true,
};

function build(): {
  readonly socket: FakeSocket;
  readonly stream: FakeStream;
  readonly connection: ClientConnection;
} {
  const socket = new FakeSocket();
  const connection = new ClientConnection(
    socket as unknown as ServerWebSocket<undefined>
  );
  return { socket, stream: new FakeStream(), connection };
}

test("replays from the cursor, then goes live", async () => {
  const { socket, stream, connection } = build();
  stream.append(2);
  stream.append(3);

  stream.attachTo(connection, 2);
  stream.append(4);

  expect(socket.seqs).toEqual([3, 4]);
  expect(connection.seq).toBe(4);
});

test("hands a small resume over as one frame", async () => {
  const { socket, stream, connection } = build();
  for (const seq of [2, 3, 4, 5]) {
    stream.append(seq);
  }

  stream.attachTo(connection);

  expect(socket.frames).toHaveLength(1);
  expect(socket.seqs).toEqual([2, 3, 4, 5]);
});

const FRAME_LIMIT = 1 << 20;
const LARGE_TEXT = "界".repeat(200_000);

test("a backpressured attach advances the cursor after each accepted chunk", async () => {
  const { socket, stream, connection } = build();
  for (const seq of [2, 3, 4, 5, 6]) {
    stream.append(seq, seq === 4 ? LARGE_TEXT.repeat(2) : LARGE_TEXT);
  }
  socket.buffering = true;

  stream.attachTo(connection);
  expect(socket.seqs).toEqual([2, 3]);
  expect(connection.seq).toBe(3);

  socket.buffered = 0;
  connection.onDrain();
  await until(() => connection.seq === 4, "the oversized event");
  expect(socket.seqs).toEqual([2, 3, 4]);

  socket.buffered = 0;
  connection.onDrain();
  await until(
    () => socket.events.at(-1)?.type === "session_state",
    "the final chunk"
  );
  expect(connection.seq).toBe(6);
  expect(socket.events).toEqual([
    ...stream.durable,
    { type: "session_state", ...STATE },
  ]);
  for (const text of socket.frames) {
    const frame = JSON.parse(text) as Extract<ServerEvent, { type: "replay" }>;
    if (Buffer.byteLength(text) > FRAME_LIMIT) {
      expect(frame.events).toEqual([stream.durable[2]!]);
    }
  }
});

test("a backpressured live batch delivers the retirement with its durable message", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);
  const sent = socket.events.length;
  const saved = {
    type: "message",
    seq: 2,
    role: "assistant",
    messageId: "saved",
    text: LARGE_TEXT.repeat(2),
    timestamp: 0,
  } as const;
  const retired = {
    type: "message_retire",
    messageId: "live",
    replacedBy: "saved",
  } as const;
  stream.durable.push(saved);
  socket.buffering = true;
  stream.emit({ type: "replay", events: [saved, retired] });

  expect(connection.seq).toBe(saved.seq);
  expect(socket.events.slice(sent)).toEqual([saved, retired]);
});

test("reconciles events that land during a drain replay", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);

  socket.dropping = true;
  stream.append(2);
  socket.dropping = false;
  connection.onDrain();
  stream.append(3);
  stream.ephemeral();
  await until(() => connection.seq === 3, "the drain replay");

  expect(socket.seqs).toEqual([2, 3]);
  expect(socket.events.at(-1)?.type).toBe("session_state");
  expect(
    socket.events.filter((event) => event.type === "text_delta")
  ).toHaveLength(0);
});

test("passes a batch the session framed on to the socket whole", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);
  const sent = socket.frames.length;

  stream.drain(2, 3);

  expect(socket.frames).toHaveLength(sent + 1);
  expect(socket.seqs).toEqual([2, 3]);
  expect(connection.seq).toBe(3);
});

test("reconciles a batch that lands during a drain replay", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);

  socket.dropping = true;
  stream.append(2);
  socket.dropping = false;
  connection.onDrain();
  stream.drain(3, 4);
  await until(() => connection.seq === 4, "the drain replay");

  expect(socket.seqs).toEqual([2, 3, 4]);
});

test("drops events while lagging and re-derives them on drain", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);

  socket.buffered = 4 << 20;
  stream.append(2);
  expect(socket.seqs).toEqual([2]);

  stream.append(3);
  stream.append(4);
  stream.ephemeral();
  expect(socket.seqs).toEqual([2]);

  socket.buffered = 0;
  connection.onDrain();
  await until(() => socket.seqs.length === 3, "the resync");

  expect(socket.seqs).toEqual([2, 3, 4]);
  expect(connection.seq).toBe(4);
});

test.each([false, true])(
  "a stale drain replay cannot affect the new attachment (rejects: %s)",
  async (rejects) => {
    const { socket, stream, connection } = build();
    stream.attachTo(connection);
    socket.buffered = 4 << 20;
    stream.append(2);
    const missed = stream.append(3);

    const resync = Promise.withResolvers<readonly StreamEvent[]>();
    spyOn(stream, "replay").mockReturnValueOnce(resync.promise);
    socket.buffered = 0;
    connection.onDrain();
    stream.append(4);

    const next = new FakeStream("next");
    next.append(2);
    connection.send({
      type: "attached",
      sessionId: next.sessionId,
      cwd: STATE.cwd,
      head: 2,
      start: 0,
      pimVersion: "test",
      piVersion: "test",
    });
    next.attachTo(connection);
    if (rejects) {
      resync.reject(new Error("replay failed"));
    } else {
      resync.resolve([missed]);
    }
    await Promise.resolve();

    expect(socket.terminated).toBe(false);
    const attached = socket.events.findIndex(
      (event) => event.type === "attached"
    );
    expect(socket.events.slice(attached + 1)).toEqual([
      ...next.durable,
      { type: "session_state", ...STATE },
    ]);
  }
);

test("a failed drain replay terminates the current attachment", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);
  socket.dropping = true;
  stream.append(2);
  socket.dropping = false;
  spyOn(stream, "replay").mockRejectedValueOnce(new Error("replay failed"));

  connection.onDrain();
  await until(() => socket.terminated, "the socket to terminate");
  expect(connection.sessionId).toBeUndefined();
  expect(socket.seqs).toEqual([]);
});

test("pauses when the socket drops a frame outright", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);

  socket.dropping = true;
  stream.append(2);
  socket.dropping = false;
  stream.append(3);
  expect(socket.seqs).toEqual([]);

  connection.onDrain();
  await until(() => socket.seqs.length === 2, "the resync");
  expect(socket.seqs).toEqual([2, 3]);
});

test("a dropped response survives reattach ahead of later responses and replay", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);
  const sent = socket.frames.length;
  const first = { type: "response", id: "history", success: true } as const;
  const second = { type: "response", id: "later", success: true } as const;

  socket.dropping = true;
  connection.send(first);
  connection.onDrain(); // Still dropping: leave the head of the outbox in place.
  stream.attachTo(connection);
  socket.dropping = false;
  stream.append(2);
  connection.send(second);
  expect(socket.frames).toHaveLength(sent);

  connection.onDrain();
  await until(() => connection.seq === 2, "the resync after the outbox");
  expect(socket.events.slice(sent)).toEqual([
    first,
    second,
    stream.durable[0]!,
    { type: "session_state", ...STATE },
  ]);
});

test("a dropped broadcast does not terminate a slow connection", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);
  const broadcast = { type: "sessions_changed" } as const;

  socket.dropping = true;
  connection.send(broadcast);
  expect(socket.terminated).toBe(false);
  expect(connection.sessionId).toBe(stream.sessionId);

  socket.dropping = false;
  connection.onDrain();
  expect(
    socket.events.filter((event) => event.type === broadcast.type)
  ).toEqual([broadcast]);
  stream.append(2);
  expect(socket.seqs).toEqual([2]);
});

test("exceeding the outbox byte budget terminates the socket once", () => {
  const { socket, connection } = build();
  const terminate = spyOn(socket, "terminate");
  const reply = {
    type: "response",
    id: "history",
    success: false,
    error: LARGE_TEXT,
  } as const;
  for (const attempt of [1, 2]) {
    socket.dropping = true;
    for (let i = 0; i < 13; i += 1) {
      connection.send(reply);
    }
    expect(socket.terminated).toBe(false);
    if (attempt === 1) {
      socket.dropping = false;
      connection.onDrain();
    }
  }
  connection.send(reply);
  expect(socket.terminated).toBe(true);

  connection.send(reply);
  connection.onDrain();
  expect(terminate).toHaveBeenCalledTimes(1);
});

test("sends nothing once closed", async () => {
  const { socket, stream, connection } = build();
  stream.attachTo(connection);
  const sent = socket.frames.length;
  connection.close();

  stream.append(2);
  connection.send({ type: "response", id: "1", success: true });
  expect(socket.frames).toHaveLength(sent);
});

let tmp: string | undefined;

afterEach(async () => {
  if (tmp) {
    await rm(tmp, { recursive: true, force: true });
    tmp = undefined;
  }
});

async function childLog(): Promise<{
  readonly projection: SessionProjection;
  readonly append: (role: string, text: string) => Promise<void>;
}> {
  tmp = await mkdtemp(join(tmpdir(), "pim-watch-test-"));
  const path = join(tmp, "call_1.jsonl");
  let entries = 0;
  const append = async (role: string, text: string): Promise<void> => {
    entries += 1;
    await appendFile(
      path,
      `${JSON.stringify({
        type: "message",
        id: `entry-${entries}`,
        timestamp: "2026-09-07T10:00:00.000Z",
        message: { role, content: [{ type: "text", text }] },
      })}\n`
    );
  };
  await Bun.write(path, "");
  return { projection: new SessionProjection(path, () => "/"), append };
}

test("hands a watched child over enveloped, never in the transcript", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  await append("assistant", "three of them are in tests");
  stream.attachTo(connection);

  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);

  expect(socket.watched).toHaveLength(1);
  expect(
    socket.watched[0]?.map((event) => "seq" in event && event.seq)
  ).toEqual([1, 2]);
  expect(socket.seqs).toEqual([]);
  expect(
    socket.events.some(
      (event) =>
        event.type === "message" && event.text === "find every call site"
    )
  ).toBe(false);
});

test("retries the fresh watch boundary with the first frame on drain", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  stream.attachTo(connection);

  socket.dropping = true;
  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);
  expect(socket.terminated).toBe(false);
  expect(socket.watched).toHaveLength(0);

  socket.dropping = false;
  connection.onDrain();
  await append("assistant", "found them");
  stream.toolUpdate("call_1");
  await until(() => socket.watched.length === 2, "the second child frame");
  const frames = socket.events.filter(
    (event) => event.type === "subagent_events"
  );
  expect(frames.map((event) => event.start)).toEqual([0, undefined]);
});

test("a backpressured child watch resumes bounded chunks without repeating its cut", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", LARGE_TEXT);
  await append("assistant", LARGE_TEXT);
  await append("assistant", LARGE_TEXT);
  stream.attachTo(connection);
  socket.buffering = true;

  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);
  expect(socket.watched.flat()).toEqual(projection.since(0).slice(0, 2));

  socket.buffered = 0;
  connection.onDrain();
  expect(socket.watched.flat()).toEqual([...projection.since(0)]);
  const chunks = socket.frames.slice(1);
  expect(chunks).toHaveLength(3);
  expect(chunks.every((chunk) => Buffer.byteLength(chunk) <= FRAME_LIMIT)).toBe(
    true
  );
  const frames = socket.events.filter(
    (event) => event.type === "subagent_events"
  );
  expect(frames.map((event) => event.start)).toEqual([0, undefined, undefined]);
  expect(frames.map((event) => event.watchId)).toEqual([
    "watch-1",
    "watch-1",
    "watch-1",
  ]);
});

test("drains the child log when the parent reports its call moved", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  stream.attachTo(connection);
  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);

  await append("assistant", "three of them are in tests");
  // Ignored synchronously, so no wait is needed.
  stream.toolUpdate("call_other");
  expect(socket.watched).toHaveLength(1);

  stream.toolUpdate("call_1");
  await until(() => socket.watched.length === 2, "the child's second entry");

  expect(
    socket.watched[1]?.map((event) => "seq" in event && event.seq)
  ).toEqual([2]);
});

test("drains a finished job's last lines on the list that drops it, before its result", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  stream.attachTo(connection);
  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);
  stream.jobs("call_1");
  await until(() => socket.watched.length === 1, "the first read");

  await append("assistant", "FINAL ANSWER");
  stream.jobs();
  await until(() => socket.watched.length === 2, "the final read");

  expect(
    socket.watched
      .flat()
      .flatMap((event) => (event.type === "message" ? [event.text] : []))
  ).toContain("FINAL ANSWER");
});

test("stops draining once the watch is dropped", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  stream.attachTo(connection);
  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);

  connection.unwatchSubagent("call_2");
  expect(connection.watchedCallId).toBe("call_1");

  connection.unwatchSubagent("call_1");
  await append("assistant", "three of them are in tests");
  stream.toolUpdate("call_1");

  expect(connection.watchedCallId).toBeUndefined();
  expect(socket.watched).toHaveLength(1);
});

test("drops the watch when the socket closes", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  stream.attachTo(connection);
  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);
  const sent = socket.frames.length;

  connection.close();

  expect(connection.watchedCallId).toBeUndefined();
  await append("assistant", "three of them are in tests");
  stream.toolUpdate("call_1");
  expect(socket.frames).toHaveLength(sent);
});

test("drops the watch when the client attaches elsewhere", async () => {
  const { socket, stream, connection } = build();
  const { projection, append } = await childLog();
  await append("user", "find every call site");
  stream.attachTo(connection);
  await connection.watchSubagent("call_1", "watch-1", 0, () => projection);
  const sent = socket.frames.length;

  new FakeStream().attachTo(connection);

  expect(connection.watchedCallId).toBeUndefined();
  await append("assistant", "three of them are in tests");
  stream.toolUpdate("call_1");
  expect(socket.watched).toHaveLength(1);
  expect(socket.frames.length).toBeGreaterThan(sent);
});
