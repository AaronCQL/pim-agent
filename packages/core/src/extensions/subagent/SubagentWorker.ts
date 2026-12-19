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
  const usage = (): JobUsage => {
    const { usage, contextWindow } = capture.snapshot();
    return {
      turns: usage.turns,
      ...(child.waitingForReply() ? { waitingForReply: true } : {}),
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
      const { turns, cost, waitingForReply } = usage();
      const state = stopping ? "stopping" : "running";
      const waiting = waitingForReply && !stopping ? ", waiting for reply" : "";
      const lines = [
        `Job ${handle}: ${state} for ${Format.formatElapsed(elapsedMs)}${waiting}, ${Format.count(turns, "turn")}, $${cost.toFixed(2)}`,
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
  };
}

export const SubagentWorker = { of, scope };
