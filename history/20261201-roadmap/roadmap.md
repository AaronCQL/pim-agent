# hd-agent roadmap — synthesized from 2026 research

*Created 2026-12-01. Source: exa research across issue trackers of six coding
agents (600 most-reacted issues), Anthropic's 2026 Agentic Coding Trends
Report, JetBrains trust-calibration and control-board studies, AGENTS.md
adoption census, and multi-window workflow guides.*

## Research signals

1. **Harness, not model, is the battlefield** — 95.3% of classified defects in
   the loudest issues are harness-level; model output quality is 4.7%.
   hd-agent builds at the right layer by construction.
2. **Memory/continuity is the most-demanded capability** — claude-code #14227
   ("It's a goldfish"), codex planning.md workarounds, per-session scratchpad
   feature requests across opencode.
3. **Oversight shifts from reviewing everything to reviewing what matters** —
   Anthropic's top 2026 prediction; JetBrains's top unmet demand is
   *suggestion validation* (the assistant checking its own output).
4. **Reviewing LLM-generated changes is a trust-calibration problem, not a
   diffing problem** — developers need risk-per-file/risk-per-line signals to
   know where to read carefully. Crucially (user input): risk level alone is
   decoration — a useful signal carries *what the risk is* and *how it is
   mitigated*.
5. **Cost visibility is a standalone product category** — TokenUse/AgentBudget
   exist only for this.
6. **Mid-run steering is becoming a first-class interaction** — VSCode
   documents steer-vs-stop-vs-follow-up recovery actions.

## What already shipped (2026-12-01)

| Signal | Feature |
| --- | --- |
| Suggestion validation | `/verify-agent-changes` independent verification |
| Reviewing what matters | verdict-colored footer icon, click-to-recall reports |
| Cost visibility | burn-rate + session-cost chips |
| Runaway detection | loopwatch (report-only) |
| Human context | `/note` per-session scratch notes |
| Interaction at decision points | next-action quick replies (tab/enter) |
| Fork-workflow safety | guard per-remote protected branches |

## Roadmap

**All four items shipped 2026-12-02.** See PRs #37–#42 on
tuong-nguyen-vn/hd-agent. This document is now a historical record — new
items should start a fresh roadmap.

### Item 2 — Risk signaling in verification — ✅ shipped 2026-12-02, PR #37

**Problem.** Verify today answers "is this claim true?" but not "how much
should I care?" Developers are bad at risk analysis (user observation, backed
by JetBrains's trust-calibration study): given ten verified-clean claims,
they cannot tell which files deserve careful reading and which are safe to
skim. A bare risk *level* is insufficient — reviewers need the risk itself,
concretely, plus its mitigation.

**Design shape.**
- Enrich verification with per-file risk entries. Each entry is a triple:
  - **What**: the concrete risk in one sentence — what breaks, for whom,
    and why it matters (e.g. "migration has no down-path; a bad deploy
    cannot be rolled back without data loss").
  - **Level**: low/medium/high — as an ordering hint, never a substitute
    for the *what*.
  - **Mitigation**: the cheapest concrete action that reduces or detects
    the risk ("run against a staging dump first", "add a rollback test").
- Production line: mechanical evidence extraction (existing) feeds the
  verifier subagent; the verifier prompt gains a risk-analysis section.
  Cheap-chain only — the marginal cost is a few hundred output tokens per
  verification, gated behind the existing mechanical choice-point logic so
  routine verify runs stay lean. Consider an opt-in flag
  (`/verify-agent-changes --risk`) if cost proves noticeable.
- Presentation: risk entries grouped per file inside the verify report
  panel; the verdict icon gains a third state (e.g. red `!v`) when any
  high risk is present — attention allocation is the point.
- Non-goals: no static-analysis engine, no scoring framework, no
  per-line risk highlighting. Risk comes from the verifier's judgement
  over mechanical evidence, not from a new analysis pipeline.

**Open questions to settle before implementation.**
- Always-on vs opt-in flag (cost sensitivity).
- Does the risk analysis belong in the *same* verifier pass or a separate
  cheap follow-up call that only runs when claims verify clean-ish?
- How many entries before the report is itself noise (cap?).

### Item 1 — Session continuity: state-of-work on resume — ✅ shipped 2026-12-02, PR #38

**Problem.** "It's a goldfish." Returning users (and the agent itself after
compaction) lose the thread. Research shows users maintain planning.md files
manually because tools lack this.

**Design shape.**
- A mechanical-first "state of work" artifact per session: what was being
  done, what is pending, what the user said they were waiting on.
- Sources: journal entries (existing prompt journal), notes (`/note`),
  recent tool activity — assembled mechanically; cheap-LLM summary only
  when the assembled state is too long to read at a glance.
- Surfaced on session resume alongside the notes panel.
- Explicit non-goal: agent-driven long-term memory (privacy, staleness,
  prompt-injection surface). This is continuity, not memory.

### Item 3 — Collision awareness across parallel sessions — ✅ shipped 2026-12-02, PR #40

**Problem.** Two agent sessions in the same repo edit overlapping files
without knowing the other exists (top multi-window pain point with no good
existing solution).

**Design shape.**
- Presence files in `~/.pi/presence/`: session id, cwd, branch, heartbeat.
- On write/edit tool calls: warn (never block) when another *active* session
  in the same repo recently touched the same file. Report-only, consistent
  with loopwatch philosophy — false positives cost correctness.
- Mechanical, zero-LLM.

### Item 4 — Mid-run steering visibility — ✅ shipped 2026-12-02, PR #42

**Problem.** Pi supports steer/follow-up queues but users neither know nor
see them; the default mental model is "wait or abort".

**Design shape.**
- While the agent runs, the editor caption or border hints that typing
  steers the run instead of queuing blindly.
- Pure surfacing of existing pi capability; smallest item on the list.

## Working agreements

- One item at a time, discussed before implementation (lesson from notes).
- Every item ships with tests, live verification, and a PR against upstream.
- Mechanical-first cost discipline: LLM only where mechanical extraction
  cannot answer the question.
- Report-only philosophy for anything judgment-based: false positives cost
  correctness, false negatives cost only tokens.
