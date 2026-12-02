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

### 2. Output quality (fewer bugs, less rework)

- Evidence-grounding: agent must cite file:line before claims
- Self-checking before edits land
- Deepen verify's coverage (it already catches real bugs — 3 this week)

### 3. Process efficiency (fewer dead ends, knowing when to stop)

- Agent knowing when to ask instead of guess
- Loopwatch already covers repetition detection
- Better escalation when confidence is low

### 4. Human trust & decision efficiency

- Risk signaling, collision warnings, continuity panels already shipped
- Remaining: calibration — helping users know when to trust vs verify

## Progress log

- 2026-12-02: baseline cost measurement taken (see goal 1)
- 2026-12-02: **goal B (measurement) shipped** — `/cost` attribution lens,
  PR #44. First real reading: 30% of session cost is exploration (bulk
  reads/searches whose contents keep riding in context all session),
  validating direction A (subagent offloading) as the top cost lever.
  `other` is 40% — mostly thinking-only turns + subagent orchestration,
  refinement possible later.

## What remains (re-surface after each completion)

1. Cost/speed: direction A — subagent offloading for bulk exploration
   (now evidence-backed); direction C — model routing (riskiest, last)
2. Output quality: evidence-grounding, self-checking, deeper verify
3. Process efficiency: know-when-to-ask, low-confidence escalation
4. Human trust calibration
