import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { AgentState } from "../../shared/AgentState";
import { VerifyLine } from "../../shared/VerifyLine";
import { runSubagent } from "../subagent/subagent";
import { extractEvidence, renderEvidence } from "./evidence";

// Files changed since the last nudge/verify that trigger the gentle reminder.
export const NUDGE_THRESHOLD = 5;

export type VerifyConfig = {
  readonly autoVerify: boolean;
};

// Auto-verify is opt-in: it spends tokens without being asked, so it ships
// off until the user flips `"autoVerify": true` in .pi/verify.json.
export async function loadConfig(cwd: string): Promise<VerifyConfig> {
  try {
    const raw = await readFile(join(cwd, ".pi", "verify.json"), "utf-8");
    const parsed = JSON.parse(raw) as { autoVerify?: unknown };
    return { autoVerify: parsed.autoVerify === true };
  } catch {
    return { autoVerify: false };
  }
}

const VERIFIER_PROMPT_HEADER = `You are an independent verifier. A coding agent claims it completed work in this project. Your job: cross-check its claims against the mechanical evidence below and against the actual repository state — never trust the agent's own description.

Rules:
- Every verdict MUST cite concrete evidence: file:line you read yourself, or a tool execution outcome from the log.
- ✅ Verified — evidence confirms the claim.
- ⚠️ Unverifiable — the evidence does not exist or is insufficient to conclude. Do not guess. Most small hallucinations hide in this zone; flag them here so a human looks.
- ❌ Contradicted — evidence directly contradicts the claim (e.g. agent says "tests pass" but no test run exists in the log, or the file it claims to have created does not exist).
- Check beyond the stated claims: skim the agent's final report for any invented APIs, config keys, file paths, or behavior descriptions that have no source in the repository. Verify the ones that matter by reading the files yourself.
- Be concise. Output one section per verdict class, one line per claim with its evidence citation.

RISK ANALYSIS (always include, even when everything verifies clean):
After the verdict sections, assess the *files actually changed* for review risk. A risk entry is a triple, and the level is never a substitute for the what:
- What: the concrete risk in one sentence — what breaks, for whom, why it matters (e.g. "migration has no down-path; a bad deploy cannot be rolled back without data loss", not "database changes are risky").
- Level: low / medium / high — an ordering hint only.
- Mitigation: the cheapest concrete action that reduces or detects it, in one sentence (e.g. "run against a staging dump first").

Rules for risk entries:
- At most 5 entries, ordered high to low. If nothing deserves attention, write "No significant review risks." — do not manufacture risk to fill the section.
- Only files in the mechanical evidence count. Unverifiable claims are already flagged above; do not repeat them as risks.
- Assess impact, not just danger: use the blast radius hints when present, and when a file looks risky (removed exports, many callers, or a sensitive path like migrations/auth/payments/config), read its diff yourself — \`git diff HEAD -- <path>\` — before judging. Do NOT read every diff: one to three files, chosen by how risky they look. A behavior change with the same signature is still a risk when callers depend on the old behavior.
- Format each entry as: [level] path — what — mitigation: <action>

Example:
Review risks
- [high] src/db/migrate.ts — migration rewrites the users table in place with no down-path; a bad deploy cannot be rolled back — mitigation: test against a staging dump of production data before deploying.
- [low] src/extensions/notes/index.ts — new file format has no migration path for the legacy stamp, but legacy entries render unchanged so impact is cosmetic — mitigation: none needed beyond a glance.

MECHANICAL EVIDENCE (extracted from the session transcript, zero interpretation):
`;

// Mechanical blast-radius hints: for edited files, list exported symbols that
// no longer exist (deleted/renamed) and who still references them. Zero-LLM —
// a few greps, bounded to small output. This is what lets the verifier say
// "7 callers depend on this" instead of guessing.
export async function blastRadiusHints(
  cwd: string,
  filesEdited: readonly string[]
): Promise<string[]> {
  const hints: string[] = [];
  for (const file of filesEdited.slice(0, 6)) {
    try {
      // Symbols exported in HEAD's version but missing now were deleted or
      // renamed — the breakage-prone ones.
      const headProc = Bun.spawnSync(["git", "show", `HEAD:${file}`], { cwd });
      if (headProc.exitCode !== 0) {
        continue;
      }
      const before = headProc.stdout.toString();
      const fileHandle = Bun.file(join(cwd, file));
      if (!(await fileHandle.exists())) {
        hints.push(`- ${file}: file deleted — all previous exports are gone`);
        continue;
      }
      const after = await fileHandle.text();
      const exportPattern =
        /export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/g;
      const beforeNames = new Set<string>();
      for (const match of before.matchAll(exportPattern)) {
        beforeNames.add(match[1]!);
      }
      const afterNames = new Set<string>();
      for (const match of after.matchAll(exportPattern)) {
        afterNames.add(match[1]!);
      }
      const removed = [...beforeNames].filter((n) => !afterNames.has(n));
      for (const name of removed.slice(0, 4)) {
        const grepProc = Bun.spawnSync(
          ["grep", "-rn", "--include=*.ts", "-l", name, "src"],
          { cwd }
        );
        const callers =
          grepProc.exitCode === 0
            ? grepProc.stdout
                .toString()
                .trim()
                .split("\n")
                .filter((l) => l.length > 0 && !l.endsWith(`/${file}`))
                .slice(0, 6)
            : [];
        hints.push(
          `- ${file}: export "${name}" removed — still referenced by: ${callers.length > 0 ? callers.join(", ") : "(none found)"}`
        );
      }
    } catch {
      // Blast radius is a hint — never block verification on it.
    }
  }
  return hints;
}

// The footer icon has three states: clean when nothing needs a human,
// risk when verification passed but high-risk files deserve careful
// review, attention when claims are unverifiable or contradicted.
export function verdictOf(report: string): "clean" | "attention" | "risk" {
  if (report.includes("❌") || report.includes("⚠️ Unverifiable")) {
    return "attention";
  }
  if (/\[high\]/i.test(report)) {
    return "risk";
  }
  return "clean";
}

// Collapsed by default: a full report can run 40 lines and shove the
// editor off screen. Verification reports end with the overall verdict, so
// the collapsed view keeps the tail plus a one-line hint pointing at the
// expand toggle. Short reports always render in full.
export function collapseReport(report: string, expanded: boolean): string[] {
  const lines = report.split("\n").slice(0, 60);
  if (expanded || lines.length <= 5) {
    return lines;
  }
  const tail = lines.slice(-3);
  const hidden = lines.length - tail.length;
  return [`… ${hidden} earlier lines — /verify-report to expand`, ...tail];
}

export default function verify(pi: ExtensionAPI): void {
  let dirtyFiles = 0;
  let nudgedForBatch = false;
  let verifying = false;
  let autoVerify = false;

  pi.on("session_start", async (_event, ctx) => {
    autoVerify = (await loadConfig(ctx.cwd)).autoVerify;
  });

  async function runVerification(
    ctx: ExtensionContext,
    includePreCompaction: boolean
  ): Promise<void> {
    if (verifying) {
      return;
    }
    verifying = true;
    AgentState.set("verify", "verifying…");

    // Acknowledge the batch regardless of outcome — re-verifying is the
    // user's call once they've read the report.
    dirtyFiles = 0;
    nudgedForBatch = false;

    try {
      const entries = ctx.sessionManager.getEntries() as never[];
      const evidence = extractEvidence(entries, includePreCompaction);
      const evidenceText = renderEvidence(evidence);

      if (!evidence.finalAssistantText && evidence.toolRuns.length === 0) {
        const message =
          "Nothing to verify — no work has happened in this scope yet.";
        if (ctx.hasUI) {
          ctx.ui.notify(message, "warning");
        } else {
          console.log(message);
        }
        return;
      }

      if (ctx.hasUI) {
        ctx.ui.notify(
          "Verifying claims against evidence — this spawns an independent subagent…",
          "info"
        );
      }

      const hints = await blastRadiusHints(ctx.cwd, evidence.filesEdited);
      const blastSection =
        hints.length > 0
          ? `\n\n## blast radius hints (mechanical, zero interpretation)\n${hints.join("\n")}`
          : "";
      const prompt = `${VERIFIER_PROMPT_HEADER}\n${evidenceText}${blastSection}\n\nThe working directory is ${ctx.cwd}. Read files as needed to confirm or refute. End with a one-line overall verdict.`;

      try {
        const result = await runSubagent(
          prompt,
          ctx,
          undefined,
          undefined,
          undefined,
          ["read", "grep", "glob", "bash"],
          "Verify"
        );
        const report = result.content
          .filter((part) => part.type === "text")
          .map((part) => (part as { text: string }).text)
          .join("\n")
          .trim();

        latestReport = report;
        VerifyLine.setVerdict(verdictOf(report));
        if (ctx.hasUI) {
          reportShown = true;
          reportRecalled = false;
          renderReportWidget(ctx);
        } else {
          console.log(report);
        }
      } catch (error) {
        const message = `Verification failed to run: ${error instanceof Error ? error.message : String(error)}`;
        if (ctx.hasUI) {
          ctx.ui.notify(message, "error");
        } else {
          console.error(message);
        }
      }
    } finally {
      verifying = false;
      AgentState.clear("verify");
    }
  }

  // Count successful mutations, not calls: a failed edit leaves nothing to
  // verify. write and edit are the primary sources of hallucinated-claims
  // material; bash mutations are unbounded and can't be attributed, so they
  // don't count toward the threshold.
  pi.on("tool_result", (event) => {
    if (
      !event.isError &&
      (event.toolName === "write" || event.toolName === "edit")
    ) {
      dirtyFiles += 1;
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    if (
      !ctx.hasUI ||
      nudgedForBatch ||
      verifying ||
      dirtyFiles < NUDGE_THRESHOLD
    ) {
      return;
    }
    nudgedForBatch = true;
    if (autoVerify) {
      // Fire-and-forget: verification shouldn't block the UI, and a failure
      // is reported inside runVerification itself.
      void runVerification(ctx, false).catch(() => {});
      return;
    }
    ctx.ui.notify(
      `${dirtyFiles} files changed — run /verify-agent-changes to check the recent work for mistakes.`,
      "warning"
    );
  });

  pi.on("session_shutdown", () => {
    dirtyFiles = 0;
    nudgedForBatch = false;
  });

  let latestReport: string | null = null;
  let reportShown = false;
  // Auto-shown after a verification (collapsed to the verdict tail) vs
  // recalled by the user (full text — recalling means they want to read).
  let reportRecalled = false;

  // The report is read-once, recall-rarely: it appears automatically when a
  // verification finishes (collapsed to its verdict tail), dismisses itself
  // as soon as the user types anything — by which point it has either been
  // read or consciously ignored — and stays recallable through the footer's
  // verdict icon or /verify-report. No manual expand/collapse/dismiss
  // states: those are solutions to a problem that disappears once recall is
  // one click away.
  function renderReportWidget(ctx: ExtensionContext): void {
    if (!ctx.hasUI) {
      return;
    }
    if (!reportShown || latestReport === null) {
      ctx.ui.setWidget("verify-report", undefined);
      return;
    }
    const all = latestReport.split("\n").slice(0, 60);
    const lines = reportRecalled ? all : collapseReport(latestReport, false);
    ctx.ui.setWidget("verify-report", [
      ctx.ui.theme.fg(
        "dim",
        "── verification report · independent check · click the footer verdict icon to hide ──"
      ),
      ...lines,
    ]);
  }

  function toggleReport(ctx: ExtensionContext): void {
    if (latestReport === null) {
      if (ctx.hasUI) {
        ctx.ui.notify("No verification report yet this session.", "info");
      }
      return;
    }
    reportShown = !reportShown;
    reportRecalled = reportShown;
    renderReportWidget(ctx);
  }

  pi.on("session_start", (_event, ctx) => {
    latestReport = null;
    reportShown = false;
    VerifyLine.setVerdict(undefined);
    if (ctx.hasUI) {
      VerifyLine.setOnToggle(() => toggleReport(ctx));
    }
  });

  pi.on("input", (_event, ctx) => {
    if (reportShown) {
      reportShown = false;
      reportRecalled = false;
      renderReportWidget(ctx);
    }
    return { action: "continue" };
  });

  pi.registerCommand("verify-report", {
    description: "Toggle the verification report panel: /verify-report",
    handler: async (_args: string, ctx: ExtensionContext) => {
      toggleReport(ctx);
    },
  });

  // `verify-agent-changes` is the self-explanatory canonical name; `factcheck`
  // is the short alias. `/verify` itself is unavailable — pi's skill system
  // claims it via fuzzy matching (hd-iso-verify) before extension commands
  // resolve.
  const commandOptions = {
    description:
      "Independently verify the agent's claims about completed work: /verify-agent-changes [on|off|--all]",
    handler: async (args: string, ctx: ExtensionContext) => {
      const first = args.trim().split(/\s+/)[0] ?? "";
      if (first === "on" || first === "off") {
        autoVerify = first === "on";
        const message = `auto-verify: ${first}${autoVerify ? " — verification runs automatically after large change batches" : " — you'll get a nudge instead"} (this session; set autoVerify in .pi/verify.json to persist)`;
        if (ctx.hasUI) {
          ctx.ui.notify(message, "info");
        } else {
          console.log(message);
        }
        return;
      }
      await runVerification(ctx, args.trim().includes("--all"));
    },
  };

  pi.registerCommand("verify-agent-changes", commandOptions);
  pi.registerCommand("factcheck", commandOptions);
}
