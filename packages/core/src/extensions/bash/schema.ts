import { type Static, Type } from "typebox";
import type {
  ImageDetails,
  ImageMimeType,
  NormalisedImage,
} from "../../shared/Images";

export const STREAM_HEAD_BYTES = 8192;
export const STREAM_TAIL_BYTES = 8192;
export const WAIT_MS = 30_000;
export const JOB_TIMEOUT_MS = 30 * 60_000;
export const KILL_GRACE_MS = 2000;
export const DRAIN_GRACE_MS = 1000;

const command = Type.String({
  description: "Runs via bash -lc, so login shell init applies.",
});

function parameters(async: boolean) {
  return {
    command,
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 2 ** 31 - 1,
        description: async
          ? "Kill deadline in milliseconds over the command's entire life, including after detach. Default: 30 min (30 s for sleep-led commands)."
          : "Kill deadline in milliseconds. Default: 30 s. Raise for long-running commands.",
      })
    ),
  };
}

export const syncBashSchema = Type.Object(parameters(false));
export const bashSchema = Type.Object({
  ...parameters(true),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Detach immediately instead of waiting up to 30 s. The result arrives as bash_result.",
    })
  ),
});
export type BashInput = Static<typeof bashSchema>;

export type CapturedStream = {
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly path: string | null;
  readonly incomplete?: boolean;
  /** The log is not offered: swept away, or its presence couldn't be checked. */
  readonly lost?: "removed" | "unavailable";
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
