import { Format } from "../../shared/Format";
import { Renderer } from "../../shared/Renderer";
import type { ToolViewInput } from "../../shared/Tools";
import { Painting } from "../../view/Painting";
import type { ToolView, ViewBlock } from "../../view/ViewBlock";
import type { BashDetails, BashLiveDetails, bashSchema } from "./schema";

type BashViewInput = ToolViewInput<
  typeof bashSchema,
  BashDetails | BashLiveDetails
>;

export function bashView({ args, result, isPartial }: BashViewInput): ToolView {
  const command = commandTitle(args?.command);
  const details = result?.details;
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
