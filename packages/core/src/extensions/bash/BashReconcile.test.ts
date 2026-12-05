import { expect, spyOn, test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { JobMessage } from "../../jobs/JobMessage";
import { Jobs } from "../../jobs/Jobs";
import { usePimHome } from "../../shared/fixtures/home";
import { Proc } from "../../shared/Proc";
import type { BashSpawnDetails } from "./BashJob";
import { BashReconcile } from "./BashReconcile";

const home = usePimHome("pim-bash-reopen-");

test("a dead owner's result recovers once in the reopened session, not its fork", async () => {
  const original = SessionManager.create(home.path, home.path);
  original.appendMessage({ role: "user", content: "go", timestamp: 0 });
  const id = original.getSessionId();
  const pid = 123456;
  const details: BashSpawnDetails = {
    action: "spawn",
    jobId: "call",
    handle: "B1",
    sessionId: id,
    command: "make test",
    owner: { ...Proc.self(), pid },
    stdoutPath: "/cache/example.out",
    stderrPath: "/cache/example.err",
  };
  const spawn = original.appendMessage({
    role: "toolResult",
    toolCallId: "call",
    toolName: "bash",
    isError: false,
    details,
    content: [],
    timestamp: 0,
  });
  const path = original.getSessionFile()!;
  const reopened = SessionManager.open(path, home.path);
  const fork = SessionManager.forkFrom(path, home.path, home.path);
  using kill = spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("No such process"), { code: "ESRCH" });
  });
  const jobs = new Jobs();
  await BashReconcile.run(jobs, fork);
  expect(jobs.hasPending(fork.getSessionId())).toBe(false);
  await BashReconcile.run(jobs, reopened);
  await BashReconcile.run(jobs, reopened);
  expect(kill.mock.calls).toEqual([[pid, 0]]);
  const pending = () =>
    jobs.due(id, (message) => JobMessage.placement(reopened, message));
  const [delivery] = pending();
  expect(pending()).toHaveLength(1);
  expect(delivery).toMatchObject({
    wake: false,
    message: {
      customType: "bash_result",
      details: { jobId: "call", handle: "B1", state: "interrupted" },
      content: expect.stringContaining("/cache/example.out"),
    },
  });
  const { message } = delivery!;
  reopened.appendCustomMessageEntry(
    message.customType,
    message.content,
    message.display,
    message.details
  );
  expect(pending()).toEqual([]);
  const again = new Jobs();
  await BashReconcile.run(again, SessionManager.open(path, home.path));
  expect(again.hasPending(id)).toBe(false);

  reopened.branch(spawn);
  reopened.appendMessage({ role: "user", content: "sibling", timestamp: 1 });
  expect(reopened.getBranch().some((entry) => entry.id === spawn)).toBe(true);
  expect(reopened.getBranch().map(JobMessage.resultJobIdOf)).not.toContain(
    "call"
  );
  await BashReconcile.run(again, reopened);
  expect(again.hasPending(id)).toBe(false);
  expect(kill.mock.calls).toEqual([[pid, 0]]);
});
