import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";

// Cost attribution lens: where do this session's tokens actually go?
// Pure journal reading, computed on demand — no per-turn overhead, no LLM.
// The classification is deliberately coarse: fine-grained guesses would be
// wrong more often, and a wrong label teaches the wrong optimization.

type ActivityClass = "exploration" | "editing" | "execution" | "other";

const TOOL_CLASSES: Record<string, ActivityClass> = {
  read: "exploration",
  grep: "exploration",
  find: "exploration",
  ls: "exploration",
  web_fetch: "exploration",
  web_search: "exploration",
  journal_search: "exploration",
  view_media: "exploration",
  write: "editing",
  edit: "editing",
  bash: "execution",
  powershell: "execution",
};

function classify(toolName: string): ActivityClass {
  return TOOL_CLASSES[toolName] ?? "other";
}

export type CostReport = {
  readonly totalCost: number;
  readonly byClass: Readonly<Record<ActivityClass, number>>;
  readonly topTools: readonly { name: string; cost: number; calls: number }[];
  readonly turnCount: number;
  readonly cacheRatio: number;
  readonly costPerTurn: number;
};

type EntryLike = {
  readonly type: string;
  readonly message?: {
    readonly role?: string;
    readonly model?: string;
    readonly usage?: {
      readonly cost?: { readonly total?: number };
      readonly input?: number;
      readonly cacheRead?: number;
      readonly output?: number;
    };
    readonly durationMs?: number;
    readonly content?: unknown;
  };
};

export function analyzeCosts(entries: readonly EntryLike[]): CostReport {
  const byClass: Record<ActivityClass, number> = {
    exploration: 0,
    editing: 0,
    execution: 0,
    other: 0,
  };
  const toolStats = new Map<string, { cost: number; calls: number }>();
  let totalCost = 0;
  let turnCount = 0;
  let inputTotal = 0;
  let cacheTotal = 0;

  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "assistant") {
      continue;
    }
    const message = entry.message;
    const cost = message.usage?.cost?.total ?? 0;
    if (cost === 0 && !message.usage) {
      continue;
    }
    turnCount += 1;
    totalCost += cost;
    inputTotal += message.usage?.input ?? 0;
    cacheTotal += message.usage?.cacheRead ?? 0;

    // Attribute the turn's cost across the tools it invoked. A turn with
    // mixed tools splits evenly — wrong in detail, right on average, and
    // honest about its own granularity.
    const content = message.content;
    const tools: string[] = [];
    if (Array.isArray(content)) {
      for (const part of content as Record<string, unknown>[]) {
        if (part?.["type"] === "toolCall" && typeof part["name"] === "string") {
          tools.push(part["name"]);
        }
      }
    }
    if (tools.length === 0) {
      // Pure thinking/text turn — classify as other, cost included.
      byClass.other += cost;
      continue;
    }
    const share = cost / tools.length;
    for (const tool of tools) {
      const cls = classify(tool);
      byClass[cls] += share;
      const stat = toolStats.get(tool) ?? { cost: 0, calls: 0 };
      stat.cost += share;
      stat.calls += 1;
      toolStats.set(tool, stat);
    }
  }

  const topTools = [...toolStats.entries()]
    .map(([name, stat]) => ({ name, cost: stat.cost, calls: stat.calls }))
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 6);

  return {
    totalCost,
    byClass,
    topTools,
    turnCount,
    cacheRatio:
      inputTotal + cacheTotal > 0 ? cacheTotal / (inputTotal + cacheTotal) : 0,
    costPerTurn: turnCount > 0 ? totalCost / turnCount : 0,
  };
}

function renderReport(report: CostReport): string[] {
  const lines: string[] = [];
  const pct = (part: number) =>
    report.totalCost > 0
      ? `${Math.round((part / report.totalCost) * 100)}%`
      : "0%";
  lines.push(
    `total $${report.totalCost.toFixed(2)} across ${report.turnCount} turns — $${report.costPerTurn.toFixed(3)}/turn, cache hit ${Math.round(report.cacheRatio * 100)}%`
  );
  lines.push("");
  lines.push("cost by activity (turn cost split across its tool calls):");
  const classes: ActivityClass[] = [
    "exploration",
    "editing",
    "execution",
    "other",
  ];
  for (const cls of classes) {
    const cost = report.byClass[cls];
    if (cost > 0.001) {
      lines.push(`  ${cls.padEnd(12)} $${cost.toFixed(2)}  (${pct(cost)})`);
    }
  }
  if (report.topTools.length > 0) {
    lines.push("");
    lines.push("top tools by attributed cost:");
    for (const tool of report.topTools) {
      if (tool.cost > 0.001) {
        lines.push(
          `  ${tool.name.padEnd(12)} $${tool.cost.toFixed(2)}  (${tool.calls} calls)`
        );
      }
    }
  }
  return lines;
}

export default function costlens(pi: ExtensionAPI): void {
  const WIDGET_KEY = "cost-report";
  let lastCtx: ExtensionContext | null = null;
  let shown = false;

  function hidePanel(): void {
    if (shown && lastCtx) {
      lastCtx.ui.setWidget(WIDGET_KEY, undefined);
    }
    shown = false;
  }

  // Same read-once/recall-rarely pattern as verify and leftoff: the report
  // answers a question, and once the user moves on it has served its turn.
  pi.on("input", () => {
    hidePanel();
    return { action: "continue" };
  });

  pi.registerCommand("cost", {
    description:
      "Where this session's tokens went: /cost — run again to dismiss",
    handler: async (_args: string, ctx: ExtensionContext) => {
      lastCtx = ctx;
      if (!ctx.hasUI) {
        return;
      }
      if (shown) {
        hidePanel();
        return;
      }
      const entries = ctx.sessionManager.getEntries() as unknown as EntryLike[];
      const report = analyzeCosts(entries);
      if (report.turnCount === 0) {
        ctx.ui.notify("No turns yet in this session.", "info");
        return;
      }
      const theme = ctx.ui.theme;
      ctx.ui.setWidget(WIDGET_KEY, [
        theme.fg(
          "dim",
          `── cost lens · ${basename(ctx.sessionManager.getCwd() ?? "")} · /cost or any message dismisses ──`
        ),
        ...renderReport(report).map((line) => theme.fg("text", ` ${line}`)),
      ]);
      shown = true;
    },
  });
}
