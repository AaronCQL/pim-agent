import { Shutdown } from "../../../shared/Shutdown";
import { startBashCommand } from "../run";

const firstSignal = Shutdown.untilSignal();
const run = await startBashCommand(Bun.argv[2]!, 30_000, process.cwd());
const result = await run.foreground(undefined, undefined, {
  waitMs: 0,
  accept: (job) => job,
});
if (result.kind !== "detached") {
  throw new Error("job did not detach");
}
await firstSignal;
result.value.stop();
console.log("stopping");
await result.value.settled;
