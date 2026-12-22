# Changelog

## v0.21.0

### Features

- Background bash: commands still running after 30 seconds continue as background jobs, and `background: true` detaches at once. The result arrives later and wakes the agent. In interactive sessions, commands now have a four-hour default deadline instead of 30 seconds (1285be0, a66d789, 1b6df44, 7df707a)
- Web: open a background bash job to watch its output live (1a92bae)
- Subagents can run background bash too. A subagent finishes only when its jobs are done, and its result keeps every closing message, not just the last (461be46, f636db2)
- Automatic handoff: at 70% context usage, the agent writes a handoff note and continues with a fresh context. Change the percentage or turn it off, globally or per model, in the web model picker or with `autoHandoff` in `~/.pim/settings.json` (2d43743)
- Background subagents can message their parent with `notify`, or ask a question and wait up to five minutes for a reply. This replaces the 40% and 70% context usage alerts (2d43743, 829d05f, 502cdc6)
- Show what each subagent is doing now, including its running background commands. The agent can no longer stop a subagent with running commands unless it passes `force: true`; stopping one yourself is unchanged (9075740, 3d5ec26)
- GPT-6.3 Astra waits for background jobs with a `sleep` tool, instead of stalling until the provider drops the connection (3c6e24a, d3ea52c, ef296d4)
- Highlight Kova in the browser and the terminal (974b73e)

### Bug Fixes

- Request the one-hour prompt cache for the whole session on supported models. Switching to it when a job started re-wrote the entire context at the one-hour price (3bf10e5)
- Handoff summaries that hang are released after five minutes, and stopping a subagent just as its run starts now takes effect (829d05f)
- Markdown: brackets with no URL after them stay text instead of becoming a link (4b2a068)

### Improvements

- Tell agents to wait for a background job by ending their turn, instead of sleeping or polling `status` (1f0677f, f0857df)
- Manage bash and subagent jobs in one shared registry (1530877)
- Update Pi to 1.11.0, which adds GPT-6.3 Astra and renders long transcripts faster (560679e, 8da10f1, b62148d)

## v0.20.0

### Features

- Subagents: pick a backup model in the model modal. A subagent run that ends in an error continues the same child session on the backup, keeping the work already done (988effd)
- Web: transcripts load lazily, latest page first. Attaching replays only the newest page and older pages load as you scroll up, so long sessions open much faster (646d541)

### Bug Fixes

- Model, effort and subagent choices made mid-turn now show in the model modal at once instead of after the turn ends (988effd)
- Web: detect dead connections with a `ping` heartbeat, and redial at once when the page resumes, regains focus or comes back online after a long silence; timed-out dials no longer wait longer on each miss (1af953a)

## v0.19.2

### Improvements

- Web: update to Solid 2.0 stable (`solid-js` and `@solidjs/web` 2.0.3, `@solidjs/vite-plugin` 3.0.1) (6d9879a)

## v0.19.1

### Bug Fixes

- Web: a streamed reply keeps its row when the final message lands instead of being rebuilt, and already-rendered markdown is not re-parsed (252ebeb)
- Web: markdown table cells close open inline formatting at the pipe or line end, and an underscore inside a word is no longer read as emphasis (252ebeb)
- Web: the message jump buttons no longer summon the soft keyboard, and a fresh session focuses the composer only when a physical keyboard is present (252ebeb)

### Improvements

- Move the developer guide from `AGENTS.md` to `CONTRIBUTING.md`, linked from the README (1179338, 60e2cdb)

## v0.19.0

### Features

- `/handoff [focus]` clears the context down to a note the agent writes for a fresh agent. The transcript stays whole while the model carries on from only the note (fbaecb9)
- Nested git repositories: the web file browser enters ignored nested repositories, `glob` and `grep` name the nested repositories they skipped, and the `@` picker lists their files (24e225f, 8acc7de)
- Highlight Zig in the browser and the terminal (0f895fa)
- Web: show tool calls while the model streams their arguments, not only once they run (13c18b0)
- Web: list the file browser one folder at a time, with file-type icons and guide lines. Large repositories no longer hit a 20,000-file cap or ship the whole tree on every load (84c0fa9)
- Web: jump between prompts and final answers with Alt+↑/↓ or the composer chips; the transcript holds at the start of a long new reply, and an unread session opens on its last reply (ff681c0)

### Bug Fixes

- Diffs no longer follow `..` or symlinks out of the working directory, git runs with literal pathspecs, and refs or branch names that look like options are refused (24e225f)
- Web: a slash command is drawn only once the server answers, so extension commands no longer flash a bubble and jerk the transcript (a24821a)
- Web: focus the composer on a fresh session, and closing a dialog on mobile no longer raises the soft keyboard (ff681c0)

### Improvements

- Update the README (07093f2)

## v0.18.0

### Features

- Run background subagents on every interactive surface, with live job lists and `status`, `steer` and `stop` actions. Results wake the parent; print mode stays synchronous (125266c)
- Notify the parent at 40% and 70% subagent context usage, with colour-coded indicators and clickable job logs in the browser (c6e4ad7, e1ee26f)
- Save subagent model and reasoning effort per session; configure both main agent and subagents from the web model pill (c8de9d1)
- Web: browse and view working-tree files alongside the diff viewer (552c1df)
- Web: swipe to open and close the sessions drawer on mobile (b4ca30b)
- Web: click quotes to copy them; render subagent prompts and steering messages as dimmed Markdown (7194774, b1abc4a)

### Bug Fixes

- Web: reconnect after a phone wakes from sleep, even with a stale connection (d337aa2)
- Web: prevent Gboard's Enter handling from reopening autocomplete and selecting an unwanted suggestion (6903dfd)
- Allow a parent woken by a subagent's context notice to spawn subagents again (947fcbe)
- Return stopped subagents' results directly from `stop` and simplify their tool cards (3f1bd5b)
- Correct context-notice hand-off instructions and reject malformed statistics (9c2d0b7)
- Web: clarify restart progress and warnings; improve toasts and pause dismissal on hover or focus (00b7d4f)

### Improvements

- Upgrade pi to 1.5.2 and refresh dependencies; simplify argument validation and treat optional `null` fields as omitted (dcba0ed, 49ef199)
- Consolidate subagent accounting, delivery and tests; document delivery races (b8952fc, 87e44e3, f4879f2, 567bb6f, 4b971fb)

## v0.17.1

### Bug Fixes

- Web: a message queued mid-turn is still shown after reloading the page or opening the session in another tab (a876592)
- Web: the update and restart button in settings always runs the server update, which rebuilds the client. A page from an older version used to show a plain reload instead, which served the same stale page again (879e396)

### Improvements

- Upgrade pi to 1.4.0: sessions no longer break after a response is cut off at the output limit, compaction summaries no longer fail when the model uses a lot of reasoning, `/compact <instructions>` keeps its instructions when it splits a turn, a second TUI dialog no longer leaves the first one unanswered, the `grep` tool ignores `RIPGREP_CONFIG_PATH`, and more gateway errors are retried automatically (06fd957)

## v0.17.0

### Features

- Web: `send_file` no longer has a size limit. The 50 MB cap now applies only to Telegram, and size errors are shown in MB. Each sent file is stored as a copy, so the web surface now clears out old files in `~/.pim/attachments` on start and every hour, keeping them under 5 GB. Files under 24 hours old are always kept. Files from deleted sessions are removed first, then the oldest files go, starting with archived sessions. A cleared file shows as an "expired" chip instead of a broken download link (63fd773)

### Bug Fixes

- Web: list bullets and numbers in Markdown can now be selected and copied (fcfbc25)

### Improvements

- Upgrade pi to 1.3.0: resumed sessions keep the tools they had active, switching models drops the previous model's thinking instead of passing it on as text, the new `sessionShareDestination` setting picks where `/share` uploads, and more errors are retried automatically. `models.json` overrides of the `kimi-coding` base URL must now end in `/v1` (9658e80)

## v0.16.0

### Features

- Upgrade pi to 1.2.0: with an OpenRouter key, the model list shows only the models that key may use, with their real context sizes and prices; `PI_CLIPBOARD_OSC52=1` sends copied text to a remote client's clipboard; Anthropic requests that hit strict-tool limits are retried; Mistral streams are no longer cut off during long thinking. Custom themes are now checked against the schema at startup; point their `$schema` at `https://pi.dev/schemas/theme.schema.json`. Pim's bundled themes are already updated, and the unused `@earendil-works/pi-server` dependency is gone (94db826)

## v0.15.0

### Features

- Upgrade pi to 1.1.0: a turn cancelled mid-tool is shown as "Interrupted after" in the TUI and web (with a stop icon in the web) and reported as cancelled in Telegram, and tool output padding follows pi's `outputPad` setting (e68df5b)

### Bug Fixes

- Fix commands killed for exceeding their memory limit triggering a persistent "system is low on memory" desktop notification on KDE Plasma (1e403da)

## v0.14.2

### Bug Fixes

- Web: a `/skill:` prompt now shows as the user's typed `/skill:name` message followed by a Skill tool row, instead of the raw expanded skill text; session search and digests also match what the user typed (3b3ed84)

## v0.14.1

### Improvements

- Upgrade pi to 1.0.4: retries "model at capacity" errors, keeps the Anthropic prompt cache when tools change mid-conversation, and fixes multiline syntax highlighting in code blocks. The Azure provider is renamed from `azure-openai-responses` to `azure`; rename it in `auth.json`, `models.json` and `settings.json`, or run `/login` again (7ad4b97)

## v0.14.0

### Features

- Upgrade pi to 1.0.0 (7b3589b)

### Bug Fixes

- Fix `pim mcp` being sent to the model as a prompt (705b98a)
- Fix assorted bugs in Telegram scheduled tasks, apply-patch, file uploads, and session search (#27)
- Fix a command killed for exceeding its memory limit sometimes being reported as a plain SIGTERM (06b97dc)

### Improvements

- Code cleanup and leaner tests (#27)

## v0.13.0

### Features

- Render `mermaid` code fences as diagrams in the web client, with a diagram/source toggle, and tell the model it can use them instead of ASCII art (7d7ffed)
- Open diagrams and images in a full-screen pan-and-zoom lightbox (wheel, pinch, drag, double tap, keyboard) with a download button (b872ece)

## v0.12.1

### Bug Fixes

- Cap each bash command's memory in its own systemd scope, so an out-of-memory command is killed instead of taking down the daemon (`PIM_BASH_MEMORY_MAX` overrides the 25%-of-RAM default, or `off` disables it) (818d6a5)
- Reconnect the web client on wake, time out stuck connections, and retry every second (4b4516d)

## v0.12.0

### Features

- Upgrade pi to 0.87 and build the system prompt from its named sections (29dba38)

### Improvements

- Subagents inherit the parent's thinking level (b83a05c)
- Give Claude models the string-replace `edit` tool again instead of `apply_patch` (3a94aca)

## v0.11.0

### Features

- Show pi extensions' `notify`, `select`, `confirm` and `input` API as a modal (93ec168)
- Toggle pi extensions from web settings (c03d845)
- Make new folders within the web directory chooser (3ffb169)

### Bug Fixes

- Keep bash commands out of argv to fix `pkill -f`, and tell model not to prefix `cd <cwd> &&` (d764309)
- Prevent prompt cache thrashing by placing datetime in user input instead of system prompt (fb167e4)
- Use Commit Mono variable font (919e204)
- Fix blockquote's paragraphs (3655204)

## v0.10.0

### Features

- Add global session search (#25)
- Rework session sidebar to group by project (#24)
- Add commit and comment flow to diff view (#23)
- Rename project in session sidebar (c6a1edd)

### Bug Fixes

- Allow all skills to be searchable on web (d0d82bd)
- Fix issue where read is being marked from an idle webpage (#24)

### Improvements

- Compress the websocket frames and the static bundle (56d948d)

## v0.9.0

### Breaking Changes

- Renamed the npm package from `@aaroncql/pim-agent` to `pim-agent`. `pim update` cannot cross a rename, so install it once by hand: `bun install -g pim-agent`, then `bun remove -g @aaroncql/pim-agent` (955ecf2)
- Web and Telegram now run under one daemon unit instead of one unit each. Re-run `pim --mode daemon --install` after upgrading; the old per-surface units are superseded and the arguments they were frozen with are carried over (#22)
- The todo tool is off by default; turn it back on under `/pim` (dc96ca3)

### Features

- A browser frontend: live transcript, session list, file and command pickers, uploads, tool approvals, syntax highlighting and a mobile-first layout, served by a new websocket gateway (#16)
- Any session can be continued from either the terminal or the browser, with a turn lease deciding who holds the turn and a `/sync` when the other surface moved on (#21)
- The model can see images — pasted, uploaded or attached by path (#20)
- One daemon process serves every surface, chosen with `--surfaces web,telegram`; a surface that fails to start never takes another down (#22)
- Subagents run with pim's tools instead of pi's built-ins, and their transcripts are kept and readable rather than discarded (40009c1, c9308ef, 60c56fe)
- Supervised `pim update` from the TUI and the browser: it rebuilds the web client, restarts the daemon, and reports what it skipped (a2a4311, 6e4689d)
- A `send_file` tool that hands a file to the browser (4cd6d42)
- V4A patches for Opus and Fable 5+ (ed1bdc4)

### Improvements

- Pim is a distribution of pi loaded in-process: it resolves pi from its own dependency instead of probing PATH, so one copy of pi backs the CLI and the extensions (7a87006, caa458c)
- Split into layered packages — `core`, `tui`, `telegram`, `protocol`, `server`, `web`, `daemon` — with import boundaries enforced by a test (#16, 18b45e5)
- Bump `pi-coding-agent` to 0.85.1 (d633d83)

### Bug Fixes

- Hash subagent call ids into log paths so a long id cannot overflow the filename (5af991c)
- Name a session by its opening message rather than by its first 64KB or the draft in the composer (3030513, 7b1bf65)
- Time a turn by the session that is running, not by the tab that last looked at it (8c0400f)
- Keep pim's `--theme` flag off pi's subcommands (b19105e)
- Report a failed turn setup to the Telegram chat instead of dropping it (2ad4ae5)
- Default `ky` to no retries, so a failing request fails once (3e60104)

## v0.8.0

### Features

- Fall back across keyless web search providers, adding Firecrawl and DuckDuckGo behind Exa, with a disk-backed circuit breaker for quota rejections and the serving provider surfaced in the TUI, tool details, and Telegram (#15)

### Bug Fixes

- Skip unreadable entries during a grep scan instead of aborting the whole search (675711b)

## v0.7.0

### Features

- Expand a bare directory passed to grep's `glob` or the glob tool's `pattern` into a recursive glob instead of returning zero matches (3501231)

### Bug Fixes

- Update the pi-managed pim package during Telegram `/update`, so pi no longer loads a stale extension copy from its own package dir (4351a55)

## v0.6.1

### Bug Fixes

- Bind extensions in Telegram sessions so `session_start` reaches them and MCP initializes, and emit `session_shutdown` before disposing agents (#13)
- Break between adjacent todo and tool status entries in Telegram status messages (52559a2)
- Guard the Telegram subagent label update against empty error details (51efbcd)

### Improvements

- Bump `pi-coding-agent` to 0.82.0 (9164756)

## v0.6.0

### Features

- Update pi alongside pim in prod Telegram `/update` and report its version (1b7e3e4)

### Improvements

- Bump `pi-coding-agent` to 0.80.10 and migrate to the ModelRuntime API (54d7046)

## v0.5.0

### Features

- Render Telegram status narration as Markdown with message length caps (cafa871)

### Bug Fixes

- Require double tildes for Telegram strikethrough formatting (#12)

## v0.4.0

### Features

- Render Telegram replies and live status as Bot API 10.1 rich messages (b1afcb9)
- Reuse Exa MCP sessions and throttle free-tier web searches (60eef60)

### Improvements

- Document Telegram rich text formatting (1953b3c)

## v0.3.0

### Features

- Run file picker suggestion ranking in a worker thread to improve performance for large number of files (cebda6d)
- Scope file picker ranking to directory children and add literal fast path to improve performance for large number of files (b2d388d)
- Add a literal fast path to improve `grep` performance for large number of files (a50fee3)
- Add repo-aware file enumeration with accurate nested Git ignore handling (131483e)
- List directories in the file picker and avoid adding a trailing space on tab completion (c47deff)

### Bug Fixes

- Respect excluded edit tools when using `apply_patch` (556f991)

### Improvements

- Bump dependencies (4920aaf)
- Add edit micro benchmark and results (13541c1, 500f749)
- Add README badges (0baf591)

## v0.2.0

### Features

- Add the `apply_patch` V4A patch tool for GPT/Codex models (d0b559d)
- Show `apply_patch` operations and diff stats in Telegram status updates (5026999)
- Render `read` output with muted line numbers (0ff35ab)

### Bug Fixes

- Format `glob` targets in `grep` result titles (802026c)
- Use a hardcoded `settings.json` for the Terminal Bench 2 adapter (01f5d7f)

### Improvements

- Add the release skill (c0d9b1e)
- Refine tool descriptions (a038607)
- Add the release workflow (00150cd)
- Document `apply_patch` usage (96f52cf)
- Update Telegram feature documentation (ac2126b)
- Refresh the demo asset (76ecdbc)
- Add `Levenshtein` tests (e1928f3)
- Refresh project and benchmark READMEs (b93294c)

## v0.1.0

### Features

- Initial release
