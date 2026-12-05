import { type Static, Type } from "typebox";
import type {
  ImageDetails,
  ImageMimeType,
  NormalisedImage,
} from "../../shared/Images";

export const STREAM_HEAD_BYTES = 8192;
export const STREAM_TAIL_BYTES = 8192;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const KILL_GRACE_MS = 2000;
export const DRAIN_GRACE_MS = 1000;

export const bashSchema = Type.Object({
  command: Type.String({
    description: "Runs via bash -lc, so login shell init applies.",
  }),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: `Timeout in milliseconds. Default is ${DEFAULT_TIMEOUT_MS} (${DEFAULT_TIMEOUT_MS / 1000}s) — raise it for long-running commands like builds, test suites, training runs, or installs.`,
    })
  ),
});
export type BashInput = Static<typeof bashSchema>;

export type CapturedStream = {
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly path: string | null;
  readonly nextStart: number | null;
};

export type BashCommandResult = {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: CapturedStream;
  readonly stderr: CapturedStream;
  /** Set even when the image could not be decoded. */
  readonly stdoutSniffed: ImageMimeType | null;
  /** Set only when the image decoded and will be shown. */
  readonly stdoutImage: NormalisedImage | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  /** The limit in bytes; set when the command was SIGKILLed by something other than pim. */
  readonly memoryLimitHit: number | null;
  readonly durationMs: number;
};

type BashStreamDetails = {
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly path: string | null;
};

export type BashLiveDetails = {
  readonly live: {
    readonly lines: readonly string[];
    readonly elapsedMs: number;
  };
};

export type BashDetails = {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: BashStreamDetails;
  readonly stderr: BashStreamDetails;
  readonly image?: ImageDetails;
};
