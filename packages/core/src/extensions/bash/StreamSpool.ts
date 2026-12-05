import { unlink, utimes } from "node:fs/promises";
import { SpillCache } from "../../shared/SpillCache";

type Spill = NonNullable<Awaited<ReturnType<typeof SpillCache.create>>>;

const MAX_LOG_BYTES = 256 * 1024 ** 2;

export class StreamSpool {
  readonly path: string | null;
  private readonly spill: Spill | null;
  private intact: boolean;
  private written: number;

  constructor(
    spill: Spill | null,
    private readonly limit = MAX_LOG_BYTES
  ) {
    this.spill = spill;
    this.path = spill?.path ?? null;
    this.intact = spill !== null;
    this.written = 0;
  }

  get incomplete(): boolean {
    return !this.intact;
  }

  markIncomplete(): void {
    this.intact = false;
  }

  async touch(): Promise<void> {
    if (this.path) {
      const now = new Date(Date.now());
      await utimes(this.path, now, now).catch(() => {});
    }
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (!this.spill || !this.intact) {
      return;
    }
    const count = Math.min(chunk.length, this.limit - this.written);
    try {
      for (let at = 0; this.intact && at < count;) {
        const { bytesWritten } = await this.spill.file.write(
          chunk,
          at,
          count - at
        );
        if (bytesWritten === 0) {
          throw new Error("Empty spool write");
        }
        at += bytesWritten;
        this.written += bytesWritten;
      }
      if (count < chunk.length) {
        this.markIncomplete();
      }
    } catch {
      this.markIncomplete();
    }
  }

  async close(): Promise<void> {
    try {
      await this.spill?.file.close();
    } catch {
      this.intact = false;
    }
  }

  async discard(): Promise<void> {
    if (this.path) {
      await unlink(this.path).catch(() => {});
    }
  }
}
