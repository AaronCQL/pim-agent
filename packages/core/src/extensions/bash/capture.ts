import { Lines } from "../../shared/Lines";
import {
  type CapturedStream,
  STREAM_HEAD_BYTES,
  STREAM_TAIL_BYTES,
} from "./schema";

export class StreamCapture {
  private readonly head: Uint8Array;
  private readonly tail: Uint8Array;
  private bytes: number;

  constructor() {
    this.head = new Uint8Array(STREAM_HEAD_BYTES);
    this.tail = new Uint8Array(STREAM_TAIL_BYTES);
    this.bytes = 0;
  }

  push(chunk: Uint8Array): void {
    const headAt = Math.min(this.bytes, this.head.length);
    const headCount = Math.min(chunk.length, this.head.length - headAt);
    this.head.set(chunk.subarray(0, headCount), headAt);
    const from = Math.max(headCount, chunk.length - this.tail.length);
    const at =
      (Math.max(0, this.bytes - this.head.length) + from - headCount) %
      this.tail.length;
    const split = Math.min(chunk.length, from + this.tail.length - at);
    this.tail.set(chunk.subarray(from, split), at);
    this.tail.set(chunk.subarray(split), 0);
    this.bytes += chunk.length;
  }

  get totalBytes(): number {
    return this.bytes;
  }

  lead(n: number): Uint8Array {
    return this.head.subarray(0, Math.min(n, this.bytes));
  }

  snapshot(opaque = false): CapturedStream {
    const totalBytes = this.bytes;
    const untruncated = {
      totalBytes,
      truncated: false,
      path: null,
      nextStart: null,
    };
    if (totalBytes === 0 || opaque) {
      return { text: "", ...untruncated };
    }
    const dec = new TextDecoder();
    const head = this.lead(this.head.length);
    const afterHead = Math.max(0, totalBytes - this.head.length);
    const middle = Math.max(0, afterHead - this.tail.length);
    if (middle === 0) {
      return {
        text: dec.decode(
          Buffer.concat([head, this.tail.subarray(0, afterHead)])
        ),
        ...untruncated,
      };
    }
    const at = afterHead % this.tail.length;
    const headText = dec.decode(head);
    const tailText = dec.decode(
      Buffer.concat([this.tail.subarray(at), this.tail.subarray(0, at)])
    );
    return {
      text: `${headText}\n... ${middle} bytes truncated ...\n${tailText}`,
      totalBytes,
      truncated: true,
      path: null,
      nextStart: Lines.continuationLine(headText),
    };
  }
}
