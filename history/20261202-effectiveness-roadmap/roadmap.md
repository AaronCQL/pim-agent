# hd-agent effectiveness roadmap — cost, speed, quality, trust

*Created 2026-12-02 after completing the 2026-12-01 roadmap (all 4 items
shipped in PRs #37–#43). User directive: all four dimensions are long-term
goals. Work them one at a time; after each completes, re-surface the
remaining ones for discussion before continuing.*

## Prime directive

**Never trade correctness for efficiency.** No shortcuts that increase
hallucination. Every optimization is measured against this first — an
illumination prevented is worth more than tokens saved. The harness, not
the model, is where hallucination gets architected away: mandatory
evidence, independent verification, drift detection. Prompts are layer
one; harness is the deciding layer.

## The four long-term goals

### 1. Cost & speed efficiency (ACTIVE — started 2026-12-02)

Measured baseline from 8 recent sessions on this machine:

- $42.74 total, **all of it on gpt-6-luna** — the other models (swe-2,
  swe-2.1) cost $0 because they're internal/proxied
- 88% of input tokens are cache reads — caching already works well
- ~541K tokens of tool results in 8 sessions — output filtering potential
- 2,100+ turns total

Key insight: cost optimization here is *proxy-side* as much as client-side.
Cheap chains already exist for subtasks (next-action, leftoff, session
titles). The main-loop model choice is the remaining lever.

Directions (to be detailed when worked):
- Model routing intelligence: hard tasks to strong models, easy to cheap —
  with the routing itself never underpowered
- Tool output shaping: less tokens in → faster + cheaper (already partially
  done in hd-agent via output efficiency)
- Compaction tuning: herdr-compaction exists; measure its token savings

### 2. Output quality — ✅ shipped 2026-12-02, PR #48

Diff-review-before-done (non-trivial multi-file work rereads its own diff
as a reviewer) and scoped evidence grounding (behavior that matters is
written from in-repo usage, not memory — bounded so utility logic needs
no citation hunts).

### 3. Process efficiency — ✅ shipped 2026-12-02, PR #49

Reversibility × ambiguity ask test: ask only when both axes demand it,
state cheap assumptions inline. P0 prompt audit shipped in the same PR
with an honest negative result — no meaningful redundancy found, natural
language kept for model compliance.

### 4. Human trust & decision efficiency — ✅ shipped 2026-12-02, PR #50

Calibrated voice (verified / confident-but-unchecked / guess registers,
no numeric confidence, specific-not-blanket hedging), evidence-backed
claims, attention routing for risky work.

## Progress log

- 2026-12-02: baseline cost measurement taken (see goal 1)
- 2026-12-02: **goal B (measurement) shipped** — `/cost` attribution lens,
  PR #44. First real reading: 30% of session cost is exploration (bulk
  reads/searches whose contents keep riding in context all session),
  validating direction A (subagent offloading) as the top cost lever.
  `other` is 40% — mostly thinking-only turns + subagent orchestration,
  refinement possible later.

## What remains

**All four tracks have landed their prompt-level and measurement layers
in a single day (PRs #44–#50).** What remains is not more building — it
is observation:

1. **Measure `/cost` exploration share** over the next days of real use
   against the 30% baseline. Decides whether A2 (harness enforcement of
   offloading) is needed at all, or guidance alone moved behavior.
2. **Observe guidance behavior**: does diff-review-before-done actually
   fire on non-trivial completions? Does the ask-test reduce unnecessary
   questions without increasing wrong guesses? Does calibrated voice
   appear in real output without degenerating into hedge-mongering?
3. **Direction C — model routing**: deliberately last, highest
   hallucination risk, only worth designing once measurement data
   exists.
4. Output efficiency guidance (#47) and caption/click fixes (#41, #46)
   shipped inside this window too — observe output token share over the
   same measurement period.

This roadmap now enters its observation phase. New work should be
evidence-driven from real usage, not speculative building.

## Reminder — return to optimization in a few days (user note, 2026-12-02)

When revisiting, bring data and answer in order:

1. `/cost` exploration share in recent deep sessions vs the 30% baseline —
   did offload guidance (#45) move behavior? Decides A2 enforcement need.
2. Output token share — did output discipline (#47) compress chat text?
3. Guidance behavior evidence: diff-review firing on completions, ask-test
   question quality, calibrated voice without hedge-mongering.
4. If prompt structure optimization comes back on the table: lever 1 is
   rule-count reduction (fewer rules, better compliance) — but ONLY with
   evidence of which rules never fired. Lever 2 is context-conditional
   loading. Lever 3 (language compression) is exhausted — do not retry.

## Watch items during observation (2026-12-02)

- **`⋯N queued` badge semantics**: pi delivers steer-behavior messages at the
  next tool boundary (early), but the badge clears only at agent_end — so it
  can say "queued" after the message was already consumed. Watch whether this
  misleads in practice. If yes: either tie the count to pi's queue_update
  truth (steering+followUp arrays) or accept it as "pi still owes you work"
  rather than literal queue depth.
- UX inventory verified saturated 2026-12-02: every gap is either shipped,
  pi-core territory, or not worth building. Future UX work should be
  friction-driven from real usage, not brainstormed.
