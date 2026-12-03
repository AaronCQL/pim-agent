import {
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
  type Theme,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type {
  EditorTheme,
  TUI,
  TuiMouseEvent,
  TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { ActivityLine } from "../../shared/ActivityLine";
import { AgentState } from "../../shared/AgentState";
import { JournalLine } from "../../shared/JournalLine";
import { NextActionLine } from "../../shared/NextActionLine";
import { CollisionLine } from "../../shared/CollisionLine";
import { QueueLine } from "../../shared/QueueLine";
import { NotesLine } from "../../shared/NotesLine";
import { VerifyLine } from "../../shared/VerifyLine";
import { Paths } from "../../shared/Paths";
import { PimSettings } from "../../shared/PimSettings";
import { PromptHistory } from "../../shared/PromptHistory";
import type { GitState } from "./git";

const GIT_BRANCH_ICON = "\ue725";

export type FooterStats = {
  readonly cost: number;
  readonly burnRate: number;
  readonly contextText: string;
};

type AmpEditorOptions = {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly getGitState: () => GitState;
  readonly getStats: () => FooterStats;
  readonly initialHistory: readonly string[];
};

const MIN_INPUT_LINES = 3;
// Below this the status label reads as noise; the bare spinner is used instead.
const MIN_STATUS_WIDTH = 12;

// Pi does not export WorkingStatusIndicator, so derive it from the base class
// to keep the override in step with pi's signature.
type WorkingStatusIndicator = NonNullable<
  Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]
>;

export function fitBorder(
  left: string,
  right: string,
  width: number,
  border: (text: string) => string,
  middle = ""
): string {
  if (width <= 0) {
    return "";
  }
  if (width === 1) {
    return border("─");
  }

  let leftText = left;
  let rightText = right;
  const fixedWidth = 2;
  const minimumGap = 3;
  let leftWidth = visibleWidth(leftText);
  let rightWidth = visibleWidth(rightText);
  let overflow = fixedWidth + leftWidth + rightWidth + minimumGap - width;

  if (overflow > 0 && rightWidth > 0) {
    rightText = truncateToWidth(
      rightText,
      Math.max(0, rightWidth - overflow),
      ""
    );
    rightWidth = visibleWidth(rightText);
    overflow = fixedWidth + leftWidth + rightWidth + minimumGap - width;
  }
  if (overflow > 0 && leftWidth > 0) {
    leftText = truncateToWidth(leftText, Math.max(0, leftWidth - overflow), "");
    leftWidth = visibleWidth(leftText);
  }

  const gap = Math.max(0, width - fixedWidth - leftWidth - rightWidth);
  const middleWidth = visibleWidth(middle);
  // The middle label is the editor's scroll marker: drop it rather than
  // squeeze the labels that frame it.
  if (middleWidth > 0 && gap >= middleWidth + 1) {
    const before = Math.floor((gap - middleWidth) / 2);
    const after = gap - middleWidth - before;
    return `${border("─")}${leftText}${border("─".repeat(before))}${middle}${border("─".repeat(after))}${rightText}${border("─")}`;
  }
  return `${border("─")}${leftText}${border("─".repeat(gap))}${rightText}${border("─")}`;
}

export function formatTokens(tokens: number): string {
  if (tokens < 1_000) {
    return String(tokens);
  }
  if (tokens < 1_000_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

export function formatContext(ctx: ExtensionContext): string {
  const usage = ctx.getContextUsage();
  const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
  if (!usage || !contextWindow || usage.percent === null) {
    return "? of context";
  }
  return `${Math.round(usage.percent)}% of ${formatTokens(contextWindow)}`;
}

// A label inside a solid background block. Text sitting bare on the
// border dashes reads as a torn line; a chip makes the container explicit —
// the border visually stops at the chip's edge.
function chip(theme: Theme, fgToken: ThemeColor, text: string): string {
  return theme.bg("selectedBg", theme.fg(fgToken, ` ${text} `));
}

// Brackets frame transient states without a solid background — clearer than
// bare text on the dashes, lighter than a chip. Chips are reserved for live
// metrics (context, cost): a chip means "this number moves", brackets mean
// "pay attention now", plain text is static reference.
function bracket(theme: Theme, fgToken: ThemeColor, text: string): string {
  return (
    theme.fg("dim", "[") +
    theme.fg(fgToken, ` ${text} `) +
    theme.fg("dim", "] ")
  );
}

// Context pressure gets louder as compaction approaches: quiet gray when
// there is room, amber once the window is mostly full, red when the next
// big turn is likely to trigger compaction mid-thought.
export function contextToken(ctx: ExtensionContext): ThemeColor {
  const percent = ctx.getContextUsage()?.percent;
  if (percent === null || percent === undefined) {
    return "muted";
  }
  if (percent >= 80) {
    return "error";
  }
  if (percent >= 60) {
    return "warning";
  }
  return "muted";
}

// Basename for compact display, keeping the home tilde visible when the
// path *is* the home directory.
function basename(path: string): string {
  const stripped = path.replace(/\/+$/, "");
  const slash = stripped.lastIndexOf("/");
  return slash >= 0 ? stripped.slice(slash + 1) || stripped : stripped;
}

// Icon plus status marks only — the branch name returns on click. Users
// know which branch they're on; what they glance at is whether it's dirty
// or diverged.
function formatGitCompact(state: GitState, theme: Theme): string {
  if (!state.branch) {
    return "";
  }
  const icon = theme.fg("accent", GIT_BRANCH_ICON);
  const status: string[] = [];
  if (state.dirty) {
    status.push("!");
  }
  if (state.ahead > 0) {
    status.push(`↑${state.ahead}`);
  }
  if (state.behind > 0) {
    status.push(`↓${state.behind}`);
  }
  const suffix =
    status.length > 0 ? ` ${theme.fg("muted", `[${status.join("")}]`)}` : "";
  return ` ${icon}${suffix}`;
}

function scrollMarker(
  theme: Theme,
  arrow: string,
  hiddenLineCount: number
): string {
  // Pi spells this "↑ N more", but both ends of this border already carry
  // labels — the compact form still fits between them at typical widths.
  return hiddenLineCount > 0
    ? theme.fg("muted", ` ${arrow} ${hiddenLineCount} `)
    : "";
}

function formatGit(state: GitState, theme: Theme): string {
  if (!state.branch) {
    return "";
  }
  const branch = theme.fg("accent", `${GIT_BRANCH_ICON} ${state.branch}`);
  const status: string[] = [];
  if (state.dirty) {
    status.push("!");
  }
  if (state.ahead > 0) {
    status.push(`↑${state.ahead}`);
  }
  if (state.behind > 0) {
    status.push(`↓${state.behind}`);
  }
  const suffix =
    status.length > 0 ? ` ${theme.fg("muted", `[${status.join("")}]`)}` : "";
  return ` ${branch}${suffix}`;
}

export class AmpEditor extends CustomEditor {
  private workingStatus: WorkingStatusIndicator | undefined;
  private activityStart = -1;
  private activityEnd = -1;
  private journalStart = -1;
  private journalEnd = -1;
  private modelStart = -1;
  private modelEnd = -1;
  private showProviderPrefix = true;
  private expandPath = false;
  private expandBranch = false;
  private pathStart = -1;
  private pathEnd = -1;
  private gitStart = -1;
  private gitEnd = -1;
  private verifyStart = -1;
  private verifyEnd = -1;
  private notesStart = -1;
  private notesEnd = -1;

  public constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    private readonly options: AmpEditorOptions
  ) {
    // embedWorkingStatus makes pi hand the streaming indicator to this editor
    // instead of stacking it above; renderTopBorder() places it.
    super(tui, theme, keybindings, { paddingX: 1, embedWorkingStatus: true });
    // The caption is updated from session events outside the editor; give
    // it a way to repaint the border when the text changes.
    ActivityLine.setRenderTrigger(() => tui.requestRender());
    JournalLine.setRenderTrigger(() => tui.requestRender());
    AgentState.setRenderTrigger(() => tui.requestRender());
    VerifyLine.setRenderTrigger(() => tui.requestRender());
    NotesLine.setRenderTrigger(() => tui.requestRender());
    CollisionLine.setRenderTrigger(() => tui.requestRender());
    QueueLine.setRenderTrigger(() => tui.requestRender());
    // Seed prompt history from disk so up/down arrow navigation works across
    // sessions. Uses the base addToHistory() (not the override below) so this
    // replay doesn't immediately re-persist the same entries back to disk.
    for (const entry of options.initialHistory) {
      super.addToHistory(entry);
    }
    void PimSettings.getPowerlineShowProviderPrefix().then((show) => {
      this.showProviderPrefix = show;
    });
  }

  // When quick-reply options are offered and the editor is still empty,
  // tab/shift+tab cycle the highlight and enter accepts — those keystrokes
  // belong to the options bar, not the editor. Any other input falls
  // through to normal editing (and dismisses the bar via the input event).
  public override handleInput(data: string): void {
    const autocompleteOpen = Boolean(
      (this as unknown as { autocompleteState?: unknown }).autocompleteState
    );
    if (
      NextActionLine.active() &&
      this.getText().length === 0 &&
      !autocompleteOpen
    ) {
      if (matchesKey(data, "shift+tab")) {
        NextActionLine.cycle(-1);
        return;
      }
      if (matchesKey(data, "tab")) {
        NextActionLine.cycle(1);
        return;
      }
      if (matchesKey(data, "enter")) {
        NextActionLine.accept();
        return;
      }
    }
    super.handleInput(data);
  }

  public override addToHistory(text: string): void {
    super.addToHistory(text);
    PromptHistory.persist((this as unknown as { history: string[] }).history);
  }

  public override setWorkingStatusIndicator(
    indicator: WorkingStatusIndicator | undefined
  ): void {
    super.setWorkingStatusIndicator(indicator);
    this.workingStatus = indicator;
  }

  protected override renderTopBorder(
    width: number,
    hiddenLineCount: number
  ): string {
    const { ctx, pi } = this.options;
    const theme = ctx.ui.theme;
    const modelId = ctx.model?.id ?? "no model";
    const model =
      this.showProviderPrefix && ctx.model?.provider
        ? `${ctx.model.provider}/${modelId}`
        : modelId;
    const level = pi.getThinkingLevel();
    // Queued steering count — the only sign that guidance typed mid-turn
    // actually landed in pi's queue rather than vanishing. Amber because
    // the user is waiting on it.
    const queued = QueueLine.count();
    const queuedText =
      queued > 0 ? theme.fg("warning", ` ⋯${queued} queued `) : "";
    // Right side is static reference — plain text, no chips. Chips are for
    // live metrics; see the bottom border.
    const right =
      queuedText +
      theme.fg("success", ` ${level} `) +
      theme.fg("muted", `${model} `);
    // Click range for the model label: it ends one cell before the trailing
    // corner, starting after the thinking level and its separating space.
    this.modelEnd = width - 2;
    this.modelStart = this.modelEnd - visibleWidth(model) - 1;
    // Cost/context scan the whole session — served from an event-invalidated
    // cache so typing does no per-keystroke session walks.
    const contextText = this.options.getStats().contextText;
    const left =
      this.renderWorkingStatus(width, visibleWidth(right)) ??
      chip(theme, contextToken(ctx), contextText);

    return fitBorder(
      left,
      right,
      width,
      (text) => this.borderColor(text),
      scrollMarker(theme, "↑", hiddenLineCount)
    );
  }

  protected override renderBottomBorder(
    width: number,
    hiddenLineCount: number
  ): string {
    const { ctx } = this.options;
    const theme = ctx.ui.theme;
    const stats = this.options.getStats();
    const path = Paths.abbreviateHome(ctx.sessionManager.getCwd());
    const git = formatGit(this.options.getGitState(), theme);

    const costText =
      stats.burnRate >= 0.05
        ? `$${stats.cost.toFixed(2)}  $${stats.burnRate.toFixed(2)}/h`
        : `$${stats.cost.toFixed(2)}`;
    const cost = stats.cost > 0 ? chip(theme, "muted", costText) + " " : "";

    // Right-cluster pieces are computed before the caption because they
    // outrank it: path, git, and the status icons are reference facts the
    // user must always see, while the caption is ambient context that
    // survives truncation gracefully. The caption gets only what remains.
    const journal = JournalLine.getText();
    const journalText = journal ? theme.fg("dim", ` ${journal} `) : "";
    const verdict = VerifyLine.getVerdict();
    const verifyText = verdict
      ? verdict === "clean"
        ? theme.fg("success", " ✓v ")
        : verdict === "risk"
          ? theme.fg("error", " !v ")
          : theme.fg("warning", " !v ")
      : "";
    const collisionCount = CollisionLine.count();
    const collisionText =
      collisionCount > 0 ? theme.fg("error", ` ⚡${collisionCount} `) : "";
    // The notes icon is always visible — a feature invisible until first
    // use is a feature nobody discovers. Zero notes renders the bare glyph;
    // clicking it then shows usage guidance instead of an empty panel.
    const noteCount = NotesLine.count();
    const notesText =
      noteCount > 0
        ? theme.fg("dim", ` ✎${noteCount} `)
        : theme.fg("dim", " ✎ ");
    // Path and branch default compact — basename and icon-only — because
    // their full forms are reference data rarely needed mid-thought, and
    // every column they occupy pushes live content out of narrow panes.
    // Clicking either expands it in place; clicking again collapses.
    const pathText = this.expandPath ? path : basename(path);
    const gitState = this.options.getGitState();
    const gitCompact = formatGitCompact(gitState, theme);
    const gitShown = this.expandBranch ? git.trimEnd() : gitCompact;
    const rightClusterWidth =
      visibleWidth(collisionText) +
      visibleWidth(notesText) +
      visibleWidth(verifyText) +
      visibleWidth(journalText) +
      visibleWidth(` ${pathText}`) +
      visibleWidth(gitShown) +
      1;

    // The session label answers "which window is this" at a glance across a
    // row of terminals — the multi-window pain. It shares the caption's
    // ambient-context class: present when it fits, first to shrink when it
    // does not. Middot separator keeps it visually distinct inside the caption span, and because truncation cuts the tail, the label outlives the caption as width tightens.
    const sessionName = ctx.sessionManager.getSessionName?.() ?? "";
    const labelPrefix = sessionName ? `${sessionName} · ` : "";

    const activity = ActivityLine.getText();
    // The caption budget is the true remainder after both fixed sides —
    // border corners, cost, the right cluster, and breathing room. Explicit
    // ellipsis marks truncation; a long activity message must never push
    // path/git off the border.
    const captionBudget = Math.max(
      0,
      width - visibleWidth(cost) - rightClusterWidth - 7
    );
    const combined = labelPrefix + (activity ?? "");
    const caption = combined
      ? truncateToWidth(combined, captionBudget, "…")
      : undefined;
    // Transient agent states outrank the passive caption and get a
    // meaning-carrying color: compaction is amber (the session is about to
    // change under the user's feet), verification is accent (an audit the
    // user asked for is in flight).
    const agentState = AgentState.get();
    let left: string;
    if (agentState.label) {
      const toneToken = agentState.tone === "compact" ? "warning" : "accent";
      left = `${cost}${bracket(theme, toneToken, agentState.label)}`;
    } else {
      left = caption
        ? `${cost}${theme.fg("dim", ` ${caption} `)}`
        : cost.trimEnd();
    }
    // Click range for the caption: 1 space after the leading border, then
    // the cost text, then a space before the caption itself.
    this.activityStart = activity ? visibleWidth(cost) + 2 : -1;
    this.activityEnd = activity ? visibleWidth(left) - 2 : -1;
    const right =
      collisionText +
      notesText +
      verifyText +
      journalText +
      theme.fg("muted", ` ${pathText}`) +
      gitShown +
      theme.fg("muted", " ");
    // Click range for the memory indicator: it sits at the far right of the
    // bottom border, before the path. Compute from the end since the border
    // right-aligns the whole segment.
    const rightStart = width - 1 - visibleWidth(right);
    // Path follows the journal text; the branch segment follows the path.
    // fitBorder places the right segment at [width-1-rightWidth, width-2]
    // with a trailing corner cell at width-1; ranges assume no truncation.
    // fitBorder truncates the right segment from its left edge when the
    // border overflows. Any truncation invalidates every computed range —
    // better dead clicks than wrong targets.
    const leftWidthForFit = visibleWidth(left);
    const rightFits = 2 + leftWidthForFit + visibleWidth(right) + 3 <= width;
    if (!rightFits) {
      this.notesStart = -1;
      this.notesEnd = -1;
      this.verifyStart = -1;
      this.verifyEnd = -1;
      this.journalStart = -1;
      this.journalEnd = -1;
      this.pathStart = -1;
      this.pathEnd = -1;
      this.gitStart = -1;
      this.gitEnd = -1;
      return fitBorder(
        left,
        right,
        width,
        (text) => this.borderColor(text),
        scrollMarker(theme, "↓", hiddenLineCount)
      );
    }

    // Segments lay out left→right as: collision, notes, verify, journal,
    // path, git. Each range starts where the previous one ended.
    let cursor = rightStart;
    if (notesText) {
      this.notesStart = cursor + visibleWidth(collisionText);
      this.notesEnd = this.notesStart + visibleWidth(notesText) - 1;
    } else {
      this.notesStart = -1;
      this.notesEnd = -1;
    }
    if (verifyText) {
      this.verifyStart =
        cursor + visibleWidth(collisionText) + visibleWidth(notesText);
      this.verifyEnd = this.verifyStart + visibleWidth(verifyText) - 1;
    } else {
      this.verifyStart = -1;
      this.verifyEnd = -1;
    }
    const iconsWidth =
      visibleWidth(collisionText) +
      visibleWidth(notesText) +
      visibleWidth(verifyText);
    if (journal) {
      this.journalStart = cursor + iconsWidth;
      this.journalEnd = this.journalStart + visibleWidth(journalText) - 1;
    } else {
      this.journalStart = -1;
      this.journalEnd = -1;
    }
    const pathWidth = visibleWidth(` ${pathText}`);
    this.pathStart = cursor + iconsWidth + visibleWidth(journalText);
    this.pathEnd = this.pathStart + pathWidth - 1;
    const gitWidth = visibleWidth(gitShown);
    this.gitStart = this.pathEnd + 1;
    this.gitEnd = gitWidth > 0 ? this.gitStart + gitWidth - 1 : -1;
    if (gitWidth === 0) {
      this.gitStart = -1;
    }

    return fitBorder(
      left,
      right,
      width,
      (text) => this.borderColor(text),
      scrollMarker(theme, "↓", hiddenLineCount)
    );
  }

  public override handleMouse(
    event: TuiMouseEvent
  ): TuiMouseEventResult | undefined {
    // The model label sits in the top border (first rendered row); clicking
    // it toggles the provider prefix.
    if (
      event.type === "click" &&
      event.button === "left" &&
      event.y === 0 &&
      this.modelStart >= 0 &&
      event.x >= this.modelStart &&
      event.x <= this.modelEnd
    ) {
      this.showProviderPrefix = !this.showProviderPrefix;
      void PimSettings.setPowerlineShowProviderPrefix(this.showProviderPrefix);
      return { handled: true };
    }
    // The activity caption sits in the bottom border (last rendered row).
    if (
      event.type === "click" &&
      event.button === "left" &&
      event.y === event.height - 1
    ) {
      if (
        this.activityStart >= 0 &&
        event.x >= this.activityStart &&
        event.x <= this.activityEnd
      ) {
        ActivityLine.open();
        return { handled: true };
      }
      if (
        this.journalStart >= 0 &&
        event.x >= this.journalStart &&
        event.x <= this.journalEnd
      ) {
        JournalLine.toggle();
        return { handled: true };
      }
      if (
        this.notesStart >= 0 &&
        event.x >= this.notesStart &&
        event.x <= this.notesEnd
      ) {
        NotesLine.toggle();
        return { handled: true };
      }
      if (
        this.verifyStart >= 0 &&
        event.x >= this.verifyStart &&
        event.x <= this.verifyEnd
      ) {
        VerifyLine.toggle();
        return { handled: true };
      }
      if (
        this.gitStart >= 0 &&
        event.x >= this.gitStart &&
        event.x <= this.gitEnd
      ) {
        this.expandBranch = !this.expandBranch;
        return { handled: true };
      }
      if (
        this.pathStart >= 0 &&
        event.x >= this.pathStart &&
        event.x <= this.pathEnd
      ) {
        this.expandPath = !this.expandPath;
        return { handled: true };
      }
    }
    return super.handleMouse(event);
  }

  public override render(width: number): string[] {
    const lines = super.render(width);
    if (lines.length < 2) {
      return lines;
    }

    const missingInputLines = Math.max(0, MIN_INPUT_LINES - (lines.length - 2));
    if (missingInputLines > 0) {
      lines.splice(
        lines.length - 1,
        0,
        ...Array.from({ length: missingInputLines }, () => " ".repeat(width))
      );
    }

    return lines;
  }

  // Full label when it fits beside the model chip, bare spinner otherwise, so
  // the top border never drops the model to make room for the status.
  private renderWorkingStatus(
    width: number,
    rightWidth: number
  ): string | undefined {
    const status = this.workingStatus;
    if (!status) {
      return undefined;
    }
    const budget = width - rightWidth - 5;
    if (budget >= MIN_STATUS_WIDTH) {
      const label = status.renderInBorder(budget);
      if (visibleWidth(label) > 0) {
        return ` ${label} `;
      }
    }
    const spinner = status.renderSpinnerInBorder(
      Math.max(0, width - rightWidth - 4)
    );
    return visibleWidth(spinner) > 0 ? ` ${spinner} ` : undefined;
  }
}
