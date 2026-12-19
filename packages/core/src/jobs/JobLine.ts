import { Format, type ContextFill } from "../shared/Format";
import type { Span, Tone, ViewBlock } from "../view/ViewBlock";
import type { JobKind } from "./JobMessageKinds";
import type { JobUsage } from "./JobWorker";
import type { JobView } from "./Jobs";

/** One running job as single-line display parts; every surface paints these. */
export type JobLineParts = {
  readonly handle: string;
  /** Bash command, or subagent usage. */
  readonly stats: readonly Span[];
  /** Context when requested separately from the inline stats. */
  readonly context?: Span;
  /** Since the job started, e.g. `2m 5s`. */
  readonly elapsed: string;
};

export type ContextUsage = Pick<JobUsage, "contextTokens" | "contextWindow">;

const HANDLE = /^(?:j|S|B)(\d+)$/u;
const HANDLE_PREFIX = { subagent: "S", bash: "B" } as const;
/** Between a job row's stats, on every surface. */
const SEPARATOR = " ⬝ ";
const FILL_TONES = {
  ok: undefined,
  warn: "warning",
  full: "error",
} as const satisfies Record<ContextFill, Tone | undefined>;

/** `j3` → 3; anything else → 0. */
function handleNumber(handle: string, kind?: JobKind): number {
  if (
    kind !== undefined &&
    !handle.startsWith(HANDLE_PREFIX[kind]) &&
    !(kind === "subagent" && handle.startsWith("j"))
  ) {
    return 0;
  }
  return Number(HANDLE.exec(handle)?.[1] ?? 0);
}

function oneLine(text: string): string {
  return text
    .replace(/\s+/gu, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
}

/** The share of its context window the job fills, when both are known. */
function share(usage: ContextUsage): number | undefined {
  const { contextTokens, contextWindow } = usage;
  return contextWindow === undefined ||
    contextWindow <= 0 ||
    contextTokens === undefined
    ? undefined
    : contextTokens / contextWindow;
}

/** How full the job's context is, when both sides are known. */
function fill(usage: ContextUsage): ContextFill | undefined {
  const filled = share(usage);
  return filled === undefined ? undefined : Format.contextFill(filled * 100);
}

/** The tone every surface paints the context share in, as full as it is. */
function tone(usage: ContextUsage): Tone | undefined {
  const filled = fill(usage);
  return filled === undefined ? undefined : FILL_TONES[filled];
}

function context(usage: ContextUsage): readonly Span[] {
  const filled = share(usage);
  if (filled === undefined) {
    return [];
  }
  const toned = tone(usage);
  return [
    {
      text: `${(filled * 100).toFixed(1)}%/${Format.formatTokens(usage.contextWindow!)}`,
      ...(toned === undefined ? {} : { tone: toned }),
    },
  ];
}

function activity(job: Partial<JobUsage>, now: number): string | undefined {
  if (job.waitingForReply) {
    return "waiting for reply";
  }
  const current = job.activity;
  return (
    current &&
    `${current.label} for ${Format.formatElapsed(now - current.since)}`
  );
}

function background(
  jobs: NonNullable<JobUsage["background"]>,
  now: number
): string {
  return jobs
    .map(
      ({ handle, startedAt, title }) =>
        `${handle} · ${Format.formatElapsed(now - startedAt)} · ${title}`
    )
    .join("\n");
}

function stats(job: Partial<JobUsage>, now: number): Span[] {
  const spans: Span[] = [];
  const label = activity(job, now);
  if (label) {
    spans.push(
      job.waitingForReply ? { text: label, tone: "warning" } : { text: label }
    );
  }
  if (job.turns !== undefined) {
    spans.push({ text: Format.count(job.turns, "turn") });
  }
  if (job.cost !== undefined) {
    spans.push({ text: `$${job.cost.toFixed(2)}` });
  }
  return spans;
}

/** The current activity, turns, cost and context share. */
function usage(job: Partial<JobUsage>, now = Date.now()): readonly Span[] {
  return [...stats(job, now), ...context(job)];
}

function parts(
  job: JobView,
  now: number,
  contextPlacement: "inline" | "separate" = "inline"
): JobLineParts {
  const line = {
    handle: job.handle,
    elapsed: Format.formatElapsed(now - job.startedAt),
  };
  if (job.kind === "bash") {
    return { ...line, stats: [{ text: oneLine(job.title), code: true }] };
  }
  if (contextPlacement === "inline") {
    return { ...line, stats: usage(job, now) };
  }
  const [fillSpan] = context(job);
  return {
    ...line,
    stats: stats(job, now),
    ...(fillSpan && { context: fillSpan }),
  };
}

/** A job row's title: spans joined by a muted `SEPARATOR`, as one line. */
function row(spans: readonly Span[]): readonly ViewBlock[] {
  return spans.length === 0
    ? []
    : [
        {
          kind: "spans",
          spans: spans.flatMap((span, index): readonly Span[] =>
            index === 0 ? [span] : [{ text: SEPARATOR, tone: "muted" }, span]
          ),
        },
      ];
}

/** The model's line for a running job. */
function text(job: JobView, now: number): string {
  return [
    `- ${job.handle}`,
    Format.formatElapsed(now - job.startedAt),
    ...usage(job, now).map((span) => span.text),
    oneLine(job.title),
  ].join(" · ");
}

export const JobLine = {
  SEPARATOR,
  oneLine,
  row,
  share,
  fill,
  tone,
  context,
  activity,
  background,
  parts,
  usage,
  text,
  handleNumber,
  HANDLE_PREFIX,
};
