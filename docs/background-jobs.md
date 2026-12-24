# Background jobs

Bash and subagents use the same `Jobs` registry. Handles tell the model what it controls: `B1`, `B2`, … for bash and `S1`, `S2`, … for subagents. Each kind counts separately per session across branches. An old subagent handle `jN` counts as `SN` for allocation; persisted messages keep their original handles.

## Bash timing

| Call | Foreground wait | Default kill deadline |
| --- | --- | --- |
| Hosted (interactive TUI, web, Telegram), and their subagents | Up to 30 s | 4 hours |
| Hosted, `background: true` | Detach as soon as the group is ready | As above |
| Unhosted (print, JSON, RPC, and their subagents) | Until exit or deadline; no `background` parameter | 30 s |

`timeoutMs` overrides the kill deadline, from launch through exit, never reset at detach. It accepts integers from 1 through 2,147,483,647. Exit or a deadline at/before the wait limit wins over detach. At eight running bash jobs in a session, another command stays in the foreground even if asked to detach. Bash calls are sequential only until the tool returns: detached commands share the checkout with later calls, but each has its own `MemoryMax` when supported. Avoid dependent edits and reruns before the result arrives.

A command never waits on a credential prompt nobody can answer. Commands run without a terminal, so ssh and git would otherwise open the desktop's askpass window. Bash and pim's own git calls share `Proc.NO_PROMPT_ENV`: `SSH_ASKPASS_REQUIRE=never` decides for ssh, and an empty `GIT_ASKPASS` for git, which ignores the former. Both hold when a login profile sets `SSH_ASKPASS` again. ssh-agent keys and git credential helpers still work; an askpass program that answers without a window doesn't. Not covered: `sudo` with `SUDO_ASKPASS` set, and prompts another desktop process opens (polkit, GPG pinentry).

## Jobs in subagents

A hosted parent's subagent gets the same bash, detaching into the same registry under the child's own session id (its handles count from `B1`). Its results reach the child the way a parent's reach the parent: an idle child gets a turn, a busy one takes them at its next boundary. So a child waits like a parent on its model (see Waiting), and the subagent's run is over only when the child is idle with no job running, no result held, and no turn in flight; its answer is the last turn's. A backup still takes over a turn that errors, a wake turn included. A steer while the child waits starts a turn; otherwise it joins the turn in flight.

The jobs dock and `subagent({action: "status"})` show the child's current activity separately from its total runtime, for example `waiting on B3 for 5s`. For the child's running background commands, expand the list in the web subagent modal or ask for `subagent({action: "status", id: "S1"})`. Both show each handle, runtime and a short command preview. The modal watches the child, not its bash logs (one watch per client).

Stopping a child kills its jobs and discards their results. If it owns running background bash jobs, the parent's `stop` call is refused and lists those jobs. Wait for the child or steer it instead. To deliberately cancel the work, retry with `subagent({action: "stop", id: "S1", reason: "build superseded", force: true})`. This guard applies to the parent tool, not a user stop.

### Messages to the parent

Only background subagents have `notify`. `notify({message})` wakes the parent without ending the job. Use it when the parent can act now, for example to review a commit while tests run. Ordinary assistant text stays in the child log; neither a waiting turn nor a context percentage sends a progress report.

`notify({message, waitForReply: true})` asks a blocking question and pauses the child for up to five minutes. If input is already queued, the question isn't sent and the child receives that input normally. Otherwise, reply with `subagent({action: "steer", id: "S1", message: "…"})`. The next steer answers the waiting call directly. Stopping the child cancels the wait.

After five minutes the call returns unanswered. Silence isn't approval: continue only independent work or report the blocker. Don't poll. Ending the wait withdraws any undelivered question; a later steer reaches the child as ordinary input. Messages are distinct from the final job result.

A steer that doesn't answer a waiting call reaches the child under a one-line header (`ParentMessage`): it is from the parent, which can't see the child's text, so an answer goes through `notify`. Without it the child takes the steer for a user's message and answers in text. Clients strip the header. In small tests on Opus 5.6, children busy or waiting on a job answered through `notify` in 0 of 16 runs without a header, 4 of 16 with the rule only in `notify`'s description, 16 of 16 with a longer header, and 4 of 4 with this one; plain instructions drew no `notify`.

## Ownership and logs

- Before detach the tool owns the process group; aborting the turn stops it. The handoff changes ownership without restarting the command or closing its drains, deadline, or MemoryMax scope. After handoff, aborting the turn does not stop it. Shutdown closes registry admission before stopping jobs, then tears down the surfaces.
- When the leader exits, a detached job kills residual `cmd &` descendants in its group, even with redirection, `nohup`, or `disown`. Those descendants intentionally survive a normal foreground exit. A command that escapes its process group is not contained without a memory scope.
- From launch, each stream has a private (0600) spill file and an in-memory 8 KiB head plus 8 KiB rolling tail. SpillCache sweeps logs after seven days; running jobs refresh both logs hourly, and a final touch at close starts retention. Each log saves at most 256 MiB; the preview still follows later output. A cap, write failure, or expired drain grace leaves a gap notice when the full output is unavailable. Foreground images are sniffed from the head and decoded only within the image source cap; detached output is never decoded as an image.
- The detach reply has the handle, PGID, log paths, and up to five recent output lines, and says how to wait (see Waiting); don't poll or rerun the command. The model can use `kill -- -<pgid>`; this is an external signal and the job still reports its result. A scoped SIGKILL is only a possible memory-limit hit.

## Waiting

A job's spawn reply (bash detach, subagent spawn) tells the model to end its turn: the result wakes it. GPT-6.3 Astra is the exception. Like Codex, which gives it `clock.sleep`, it waits inside its turn; with nothing to call it emits empty reasoning until the provider drops the connection, 15 to 45 minutes later. Replaying real stalled contexts: 14 of 24 stalled with the end-turn hint, 0 of 48 with a `sleep` tool and a hint naming it.

So `sleep(duration_ms)` (1 ms to 12 h) is active only for a run on a model `Sleep.suits` (GPT-6.3 Astra, any provider; re-checked at each run start, so a model switch or a subagent's own model counts), and only that model's spawn replies say "call sleep". It returns early, "Sleep interrupted by new input", when a job's result or notice is held for the turn boundary, which then delivers it; or when a steer is already queued or arrives during sleep. A follow-up waits for the run's end, so it doesn't interrupt sleep. A parent's steer wakes only the child it targets, not its siblings. Other models never see the tool: they end the turn reliably, and a sleep tool invites polling.

A command still running 30 minutes after it detached sends its owner one `bash_notice`: the command, run time, latest output, log paths, and how to stop it. The owner is whichever session ran the command, a parent or a child, since it knows what the command is for and can kill it. The notice wakes an idle owner and interrupts `sleep`; it never stops the job, whose result still arrives. It is sent once per job, and withdrawn if the job ends or is stopped before the owner reads it. A child's parent isn't told. Thirty minutes lets most builds finish without a wasted turn and stays inside the one-hour prompt cache.

## Results and surfaces

`bash_result` carries the state (done, failed, stopped, timed out, or interrupted), exit status or signal when known, bounded output, and log paths. Like a subagent result, it lands on the spawn's branch at a turn boundary or while idle. A normal idle completion wakes the model; a user stop (TUI Escape, web Stop, Telegram cancel) queues the result without a wake. Sessions that can run jobs request one-hour prompt-cache retention on supported models for every request, since a job can wake a session after a long idle interval. Retention never changes mid-session: a one-hour request can't reuse a five-minute entry, so switching when a job starts would re-write the whole context.

If a local owner is gone, reconciliation records an interrupted result pointing at the logs. This is not proof the command died; recovery never signals an old PGID. A fork keeps copied transcript entries but does not claim the source session's in-flight jobs.

A foreground call shows only its command while it runs: no live output on any surface. Its result is the body it expands to.

In the transcript, a bash job's rows read like a subagent's: `B1 ⬝ started ⬝ <command>`, then `B1 ⬝ <state unless done> ⬝ <run time> ⬝ <command>`, the command whole, as a foreground call shows it; the label is coloured only for failure (red) or a stop (amber), since blue marks subagents. The result records the body a foreground call shows (exit code, then each stream) as `output` in its details; the TUI expands to it. PGID, log paths and the model's guidance stay in the model's text.

The TUI and web jobs dock shows the command on one line and the elapsed time since launch. Telegram lists the command and elapsed time and sends a bounded reply for each completion in the chat thread.

## Watching a job's output (web)

In the web, a bash job's started row, result row and dock row open a modal on its output. `watch_bash` names the job; the server finds its log paths in the session's own spawn record (never from the client) and reads only files directly in the spill cache. It sends the last 256 KiB of each log, from a line start, then polls every 500 ms while the socket isn't backed up and sends what was appended as `bash_output`; a log that grew by more than the window between polls, or shrank, starts over near its end. A client holds one watch, subagent or bash: opening either replaces the other. The client keeps at most 1 MiB per stream, strips ANSI escapes and lets a carriage return overwrite its line; stdout and stderr show as separate sections, since two logs can't recover their interleaving. Once the logs are swept, the modal says so and shows the result's stored body, if any. Polling, not a file watch: one `stat` per stream per tick is cheap, bounded by one watch per client, and works for jobs another process owns.
