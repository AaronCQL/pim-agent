import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { JobMessage } from "../../jobs/JobMessage";
import type { Jobs } from "../../jobs/Jobs";
import { Proc } from "../../shared/Proc";
import { BashJob } from "./BashJob";

async function run(
  jobs: Jobs,
  session: ExtensionContext["sessionManager"]
): Promise<void> {
  const id = session.getSessionId();
  const branch = session.getBranch();
  const answered = new Set(session.getEntries().map(JobMessage.resultJobIdOf));
  for (const entry of branch) {
    if (
      entry.type !== "message" ||
      entry.message.role !== "toolResult" ||
      entry.message.toolName !== "bash" ||
      entry.message.isError
    ) {
      continue;
    }
    const spawn = BashJob.fromSpawn(entry.message.details);
    if (
      !spawn ||
      spawn.sessionId !== id ||
      answered.has(spawn.jobId) ||
      jobs.has(id, spawn.jobId)
    ) {
      continue;
    }
    const owner = spawn.owner;
    if (
      Proc.isLocal(owner) &&
      (Proc.isSelf(owner) || !Proc.isAlive(owner.pid))
    ) {
      jobs.recover(id, BashJob.interrupted(spawn));
    }
  }
}

export const BashReconcile = { kind: BashJob.KIND, run } as const;
