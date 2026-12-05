# Background jobs

Bash and subagents use the same `Jobs` registry. Handles tell the model what it controls: `B1`, `B2`, … for bash and `S1`, `S2`, … for subagents. Each kind counts separately per session across branches. An old subagent handle `jN` counts as `SN` for allocation; persisted messages keep their original handles.

## Bash timing

| Call | Foreground wait | Default kill deadline |
| --- | --- | --- |
| Hosted (interactive TUI, web, Telegram) | Up to 30 s | 30 min |
| Hosted, first word `sleep` | Until exit or deadline; never auto-detaches | 30 s |
| Hosted, `background: true` | Detach as soon as the group is ready | As above |
| Unhosted (print, JSON, RPC, and subagent children) | Until exit or deadline; no `background` parameter | 30 s |

`timeoutMs` overrides the kill deadline, from launch through exit, never reset at detach. It accepts integers from 1 through 2,147,483,647. Exit or a deadline at/before the wait limit wins over detach. At eight running bash jobs in a session, another command stays in the foreground even if asked to detach. Bash calls are sequential only until the tool returns: detached commands share the checkout with later calls, but each has its own `MemoryMax` when supported. Avoid dependent edits and reruns before the result arrives.

## Ownership and logs

- Before detach the tool owns the process group; aborting the turn stops it. The handoff changes ownership without restarting the command or closing its drains, deadline, or MemoryMax scope. After handoff, aborting the turn does not stop it. Shutdown closes registry admission before stopping jobs, then tears down the surfaces.
- When the leader exits, a detached job kills residual `cmd &` descendants in its group, even with redirection, `nohup`, or `disown`. Those descendants intentionally survive a normal foreground exit. A command that escapes its process group is not contained without a memory scope.
- From launch, each stream has a private (0600) spill file and an in-memory 8 KiB head plus 8 KiB rolling tail. SpillCache sweeps logs after seven days; running jobs refresh both logs hourly, and a final touch at close starts retention. Each log saves at most 256 MiB; the preview still follows later output. A cap, write failure, or expired drain grace leaves a gap notice when the full output is unavailable. Foreground images are sniffed from the head and decoded only within the image source cap; detached output is never decoded as an image.
- The detach reply has the handle, PGID, log paths, and up to five recent output lines. End the turn to wait; don't sleep, poll, or rerun the command. The model can use `kill -- -<pgid>`; this is an external signal and the job still reports its result. A scoped SIGKILL is only a possible memory-limit hit.

## Results and surfaces

`bash_result` carries the state (done, failed, stopped, timed out, or interrupted), exit status or signal when known, bounded output, and log paths. Like a subagent result, it lands on the spawn's branch at a turn boundary or while idle. A normal idle completion wakes the model; a user stop (TUI Escape, web Stop, Telegram cancel) queues the result without a wake. Both job kinds extend prompt-cache retention on supported models while running, since either can wake a session after a long idle interval.

If a local owner is gone, reconciliation records an interrupted result pointing at the logs. This is not proof the command died; recovery never signals an old PGID. A fork keeps copied transcript entries but does not claim the source session's in-flight jobs.

In the transcript, a bash job's rows read like a subagent's: `B1 ⬝ started ⬝ <command>`, then `B1 ⬝ <state unless done> ⬝ <run time> ⬝ <command>`, the command shortened to one line; the label is coloured only for failure (red) or a stop (amber), since blue marks subagents. Expanded, the started row shows the full command (only if shortened) and the result row the body a foreground call shows (exit code, then each stream), recorded as `output` in the result's details. PGID, log paths and the model's guidance stay in the model's text.

The TUI and web jobs dock shows the command, elapsed time since launch and latest output line, with at most one tail refresh per second per session. Bash has no watch modal. Telegram lists the command and elapsed time, without a live tail, and sends a bounded reply for each completion in the chat thread.
