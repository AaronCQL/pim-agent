import { JobLine } from "../../jobs/JobLine";
import { Format } from "../../shared/Format";
import { Renderer } from "../../shared/Renderer";
import type { ToolViewInput } from "../../shared/Tools";
import { Painting } from "../../view/Painting";
import type { Span, Tone, ToolView } from "../../view/ViewBlock";
import type {
  BashJobState,
  BashNoticeDetails,
  BashResultDetails,
  BashSpawnDetails,
} from "./BashJob";
import type { BashDetails, bashSchema, syncBashSchema } from "./schema";

type BashViewInput = ToolViewInput<
  typeof bashSchema | typeof syncBashSchema,
  BashDetails | BashSpawnDetails
>;

export function bashView({ args, result }: BashViewInput): ToolView {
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

/** Only what needs noticing is coloured; blue stays the subagent's. */
const STATE_TONES = {
  done: undefined,
  failed: "error",
  "timed out": "error",
  stopped: "warning",
  interrupted: "error",
} as const satisfies Record<BashJobState, Tone | undefined>;

/** A detached call, laid out like a started subagent. */
function spawnedView(handle: string, command: string): ToolView {
  return {
    label: "Bash",
    icon: "terminal",
    title: JobLine.row([
      { text: handle },
      { text: "started", tone: "muted" },
      { text: command, code: true },
    ]),
  };
}

/** A `bash_notice` message: the command has been running for long. */
export function bashNoticeView(details: BashNoticeDetails): ToolView {
  return {
    label: "Bash",
    labelTone: "warning",
    icon: "terminal",
    title: JobLine.row([
      { text: details.handle },
      { text: "still running", tone: "warning" },
      { text: Format.formatElapsed(details.runningMs), tone: "muted" },
      { text: details.command, code: true },
    ]),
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
    { text: details.command, code: true },
  ];
  return {
    label: "Bash",
    ...(state === "done" ? {} : { labelTone: STATE_TONES[state] }),
    icon: "terminal",
    title: JobLine.row(spans),
    body: [{ kind: "text", text: output }],
  };
}
