import { JobLine } from "../../jobs/JobLine";
import { Format } from "../../shared/Format";
import { Renderer } from "../../shared/Renderer";
import type { ToolViewInput } from "../../shared/Tools";
import { Painting } from "../../view/Painting";
import type { Span, Tone, ToolView, ViewBlock } from "../../view/ViewBlock";
import type {
  BashJobState,
  BashResultDetails,
  BashSpawnDetails,
} from "./BashJob";
import type {
  BashDetails,
  BashLiveDetails,
  bashSchema,
  syncBashSchema,
} from "./schema";

type BashViewInput = ToolViewInput<
  typeof bashSchema | typeof syncBashSchema,
  BashDetails | BashLiveDetails | BashSpawnDetails
>;

export function bashView({ args, result, isPartial }: BashViewInput): ToolView {
  const command = commandTitle(args?.command);
  const details = result?.details;
  if (details && "action" in details) {
    return spawnedView(details.handle, command);
  }
  const view = {
    label: "Bash",
    icon: "terminal",
    // Not `text`: that would join a multi-line command onto one line.
    title: [
      {
        kind: "spans",
        spans: [{ text: command, code: true }],
      },
    ],
  } as const satisfies ToolView;

  if (isPartial && details && "live" in details) {
    const { elapsedMs, lines } = details.live;
    const summary: ViewBlock[] = [
      {
        kind: "text",
        text: `Running · ${Format.formatElapsed(elapsedMs)}`,
        tone: "muted",
      },
    ];
    if (lines.length > 0) {
      summary.push({ kind: "text", text: lines.join("\n") });
    }
    return { ...view, summary };
  }

  const image = details && "image" in details ? details.image : undefined;
  return {
    ...view,
    body: [
      ...(image ? Painting.imageBlocks(image, command) : []),
      { kind: "text", text: Renderer.firstText(result) },
    ],
  };
}

function commandTitle(command: unknown): string {
  return typeof command === "string" && command !== "" ? command : "...";
}

/** Longer commands shorten to this many characters on a job row. */
const COMMAND_CHARS = 60;

/** Only what needs noticing is coloured; blue stays the subagent's. */
const STATE_TONES = {
  done: undefined,
  failed: "error",
  "timed out": "error",
  stopped: "warning",
  interrupted: "error",
} as const satisfies Record<BashJobState, Tone | undefined>;

/** A detached call, laid out like a started subagent: the full command only when the row shortens it. */
function spawnedView(handle: string, command: string): ToolView {
  const short = shortCommand(command);
  return {
    label: "Bash",
    icon: "terminal",
    title: JobLine.row([
      { text: handle },
      { text: "started", tone: "muted" },
      { text: short, code: true },
    ]),
    ...(short === command
      ? {}
      : { body: [{ kind: "text", text: command, tone: "muted" }] }),
  };
}

/** A `bash_result` message, laid out like a subagent result; expanded, the body a foreground call shows. */
export function bashResultView(
  details: BashResultDetails,
  content: string
): ToolView {
  const { state, durationMs } = details;
  // Results from before `output` existed: the model's text minus its `[bash job …]` header.
  const output = details.output ?? content.split("\n").slice(1).join("\n");
  const spans: Span[] = [
    { text: details.handle },
    ...(state === "done" ? [] : [{ text: state, tone: STATE_TONES[state] }]),
    ...(durationMs === undefined
      ? []
      : [{ text: Format.formatElapsed(durationMs), tone: "muted" as const }]),
    { text: shortCommand(details.command), code: true },
  ];
  return {
    label: "Bash",
    ...(state === "done" ? {} : { labelTone: STATE_TONES[state] }),
    icon: "terminal",
    title: JobLine.row(spans),
    body: [{ kind: "text", text: output }],
  };
}

function shortCommand(command: string): string {
  const line = JobLine.oneLine(command);
  return line.length <= COMMAND_CHARS
    ? line
    : `${line.slice(0, COMMAND_CHARS - 1).trimEnd()}…`;
}
