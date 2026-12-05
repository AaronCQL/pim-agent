import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

import type { JobUsage, JobWorker } from "../../jobs/JobWorker";
import type { JobScope } from "../../jobs/Jobs";
import { Format } from "../../shared/Format";
import { OutputBudget } from "../../shared/OutputBudget";
import { formatCallTitle } from "./render";
import {
  applyOutputCap,
  type SubagentChild,
  type SubagentDetails,
} from "./subagent";
import { SubagentNotice } from "./SubagentNotice";
import { SubagentResult } from "./SubagentResult";

const KIND = "subagent";
const PEEK_MESSAGES = 3;

const scope: JobScope = {
  kind: KIND,
  missing: (ref, hint) =>
    `No running subagent job with handle or id "${ref}"; it may have finished, and its result arrives as a subagent_result message. ${hint}`,
};

function of(
  prompt: string,
  child: SubagentChild
): JobWorker<AgentToolResult<SubagentDetails>> {
  const capture = child.capture;
  const title = formatCallTitle(prompt);
  let noticed: ReturnType<typeof SubagentNotice.level>;
  const usage = (): JobUsage => {
    const { usage, contextWindow } = capture.snapshot();
    return {
      turns: usage.turns,
      cost: usage.cost,
      ...(usage.contextTokens === undefined
        ? {}
        : { contextTokens: usage.contextTokens }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    };
  };
  return {
    kind: KIND,
    title,
    settled: child.result,
    stop: child.stop,
    steer: child.steer,
    usage,
    detail: ({ handle, elapsedMs, stopping }) => {
      const { turns, cost } = usage();
      const lines = [
        `Job ${handle}: ${stopping ? "stopping" : "running"} for ${Format.formatElapsed(elapsedMs)}, ${Format.count(turns, "turn")}, $${cost.toFixed(2)}`,
        `Prompt: ${title}`,
        ...SubagentResult.toolLines(capture.recentTools()),
      ];
      const newestFirst = capture.messages().slice(-PEEK_MESSAGES).reverse();
      const { visible } = OutputBudget.applyByteCap(newestFirst, {
        maxBytes: OutputBudget.maxBytes / 2,
        separator: "\n\n",
      });
      if (visible.length > 0) {
        lines.push("Latest messages:", [...visible].reverse().join("\n\n"));
      }
      return applyOutputCap(lines.join("\n")).text;
    },
    result: ({ jobId, handle }, end) =>
      SubagentResult.of(
        { jobId, handle, prompt },
        {
          ...end,
          details: capture.details(),
          tools: capture.recentTools(),
        }
      ),
    notice: ({ jobId, handle, elapsedMs }) => {
      if (noticed === "full") {
        return undefined;
      }
      const measured = usage();
      const { contextTokens, contextWindow } = measured;
      if (contextTokens === undefined || contextWindow === undefined) {
        return undefined;
      }
      const level = SubagentNotice.level(measured);
      if (level === undefined || level === noticed) {
        return undefined;
      }
      noticed = level;
      return SubagentNotice.of(
        { ...measured, contextTokens, contextWindow, jobId, handle, elapsedMs },
        capture.recentTools()
      );
    },
  };
}

export const SubagentWorker = { of, scope };
