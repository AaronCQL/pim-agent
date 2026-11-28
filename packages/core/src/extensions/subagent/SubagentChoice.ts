import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";

import { Json } from "../../shared/Json";
import { ModelId } from "../../shared/ModelId";

const CUSTOM_TYPE = "pim-subagent-choice";

/** What a session's subagents run on; an absent field follows the main agent. */
export type SubagentChoice = {
  /** `provider/id`. */
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
  /** `provider/id` a run that ends in an error continues on; absent = none. */
  readonly backup?: string;
};

/** `null` goes back to the default; an absent field is left alone. */
export type SubagentChoicePatch = {
  readonly model?: string | null;
  readonly thinking?: ThinkingLevel | null;
  readonly backup?: string | null;
};

type Entries = readonly {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
}[];

type Running = {
  readonly model: Model<Api> | undefined;
  readonly thinkingLevel: ThinkingLevel;
};

type Resolved = Running & { readonly backup?: Model<Api> };

function of(
  model: string | undefined,
  thinking: ThinkingLevel | undefined,
  backup: string | undefined
): SubagentChoice {
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(backup === undefined ? {} : { backup }),
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The last choice written anywhere in the file. */
function read(entries: Entries): SubagentChoice {
  const entry = entries.findLast(
    (candidate) =>
      candidate.type === "custom" && candidate.customType === CUSTOM_TYPE
  );
  const data = Json.asRecord(entry?.data);
  return of(
    text(data?.["model"]),
    text(data?.["thinking"]) as ThinkingLevel | undefined,
    text(data?.["backup"])
  );
}

function append(
  session: { appendCustomEntry(customType: string, data?: unknown): string },
  choice: SubagentChoice
): void {
  session.appendCustomEntry(CUSTOM_TYPE, choice);
}

function patched(
  choice: SubagentChoice,
  patch: SubagentChoicePatch
): SubagentChoice {
  const pick = <T>(now: T | undefined, next: T | null | undefined) =>
    next === undefined ? now : (next ?? undefined);
  return of(
    pick(choice.model, patch.model),
    pick(choice.thinking, patch.thinking),
    pick(choice.backup, patch.backup)
  );
}

function same(a: SubagentChoice, b: SubagentChoice): boolean {
  return (
    a.model === b.model && a.thinking === b.thinking && a.backup === b.backup
  );
}

/** A chosen model that is no longer available falls back to the main agent's; a backup that is not available, or is the model itself, is none. */
function resolve(
  choice: SubagentChoice,
  main: Running,
  available: () => readonly Model<Api>[]
): Resolved {
  const find = (id: string | undefined) =>
    id === undefined
      ? undefined
      : available().find((model) => ModelId.of(model) === id);
  const model = find(choice.model) ?? main.model;
  const backup = find(choice.backup);
  return {
    model,
    thinkingLevel: choice.thinking ?? main.thinkingLevel,
    ...(backup === undefined ||
    (model !== undefined && ModelId.of(model) === ModelId.of(backup))
      ? {}
      : { backup }),
  };
}

export const SubagentChoice = { read, append, patched, same, resolve };
