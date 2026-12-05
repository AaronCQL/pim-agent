import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Jobs } from "../../jobs/Jobs";
import { WAIT_HINT } from "../../jobs/waitHint";
import { Proc } from "../../shared/Proc";
import { Images } from "../../shared/Images";
import { SpillCache } from "../../shared/SpillCache";
import { Tools } from "../../shared/Tools";
import { BashJob, type BashSpawnDetails } from "./BashJob";
import { detailsOf, formatResult, isErrorResult } from "./format";
import { imageNote } from "./image";
import { bashView } from "./render";
import { startBashCommand } from "./run";
import {
  type BashDetails,
  type BashInput,
  type BashLiveDetails,
  bashSchema,
  JOB_TIMEOUT_MS,
  syncBashSchema,
  WAIT_MS,
} from "./schema";

export default function (pi: ExtensionAPI, jobs?: Jobs): void {
  SpillCache.installSweeper();
  Tools.register<
    typeof bashSchema | typeof syncBashSchema,
    BashDetails | BashLiveDetails | BashSpawnDetails
  >(pi, {
    name: "bash",
    label: "bash",
    description:
      "Execute a bash command in the cwd from <environment>. " +
      "Never prefix `cd <cwd> &&`; pass paths relative to cwd or absolute. " +
      "Calls that finish in the foreground return exit code, signal (if any), and stdout/stderr captured separately. " +
      "A successful foreground call returns png/jpeg/gif/webp stdout as a picture. " +
      "Prefer commands that emit only what you need; keep output as small as possible." +
      (jobs === undefined
        ? ""
        : " Commands still running at 30 s detach as bash jobs (B1, B2, …); background: true detaches immediately. " +
          "Commands led by sleep never auto-detach. With 8 running bash jobs, further commands stay in the foreground. " +
          "A detached call returns a handle immediately and its result later, without an image. " +
          "A detached command overlaps later calls in the same checkout. Memory limits are per command, not shared. " +
          "Do not make dependent edits or rerun the command before its bash_result arrives."),
    parameters: jobs === undefined ? syncBashSchema : bashSchema,
    renderShell: "self",
    effect: { kind: "unbounded" },
    executionMode: "sequential",
    async execute(id, params, signal, onUpdate, ctx) {
      const {
        command,
        timeoutMs: requestedTimeoutMs,
        background,
      } = params as BashInput;
      const sleepLed = /^\s*sleep(?=$|[\s;&|<>])/u.test(command);
      const timeoutMs =
        requestedTimeoutMs ?? (jobs && !sleepLed ? JOB_TIMEOUT_MS : WAIT_MS);

      if (signal?.aborted) {
        throw new Error("Command aborted before execution.");
      }

      const live =
        onUpdate &&
        ((details: BashLiveDetails) => onUpdate({ content: [], details }));
      const run = await startBashCommand(command, timeoutMs, ctx.cwd, signal);
      const result = await run.foreground(
        signal,
        live,
        !jobs || (sleepLed && !background)
          ? undefined
          : {
              waitMs: background ? 0 : WAIT_MS,
              accept(run) {
                const session = ctx.sessionManager;
                const sessionId = session.getSessionId();
                if (
                  !jobs.accepting ||
                  jobs.count(sessionId, BashJob.KIND) >= BashJob.LIMIT
                ) {
                  return undefined;
                }
                const job = jobs.spawn(sessionId, {
                  callId: id,
                  lastHandle: Jobs.lastHandle(
                    session.getEntries(),
                    BashJob.KIND
                  ),
                  start: () => BashJob.of(command, run, timeoutMs),
                });
                const details: BashSpawnDetails = {
                  action: "spawn",
                  jobId: id,
                  handle: job.handle,
                  command,
                  sessionId,
                  owner: Proc.self(),
                  stdoutPath: run.stdoutPath,
                  stderrPath: run.stderrPath,
                };
                const text = [
                  `Started bash job ${job.handle} (pgid ${run.pgid}).`,
                  ...BashJob.logLines(run),
                  ...run.preview(),
                  `${WAIT_HINT} Don't rerun it. Stop it with \`kill -- -${run.pgid}\`.`,
                ].join("\n");
                return { content: [{ type: "text" as const, text }], details };
              },
            }
      );
      if (result.kind === "detached") {
        return result.value;
      }
      const settled = result.result;
      const text = formatResult(settled, timeoutMs);
      if (isErrorResult(settled)) {
        throw new Error(text);
      }

      const content: AgentToolResult<BashDetails>["content"] = [
        { type: "text", text },
      ];
      const image = settled.stdoutImage;
      if (image !== null) {
        const vision = Images.canSee(ctx.model);
        const note = imageNote(image, vision);
        content.push(
          ...(vision
            ? Images.contentOf(image, note)
            : [{ type: "text" as const, text: note }])
        );
      }

      return {
        content,
        details: detailsOf(settled),
      };
    },
    toViewModel: bashView,
  });
}
