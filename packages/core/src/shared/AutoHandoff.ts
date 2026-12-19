import { ModelId } from "./ModelId";
import { PimSettings } from "./PimSettings";

export type AutoHandoffSettings = {
  readonly default: number | false;
  readonly models: Readonly<Record<string, number | false>>;
};

async function settings(): Promise<AutoHandoffSettings> {
  const config = await PimSettings.get("autoHandoff");
  return { default: config.default ?? 70, models: config.models ?? {} };
}

async function percent(
  model: { readonly provider: string; readonly id: string } | undefined
): Promise<number | false> {
  const config = await settings();
  return model === undefined
    ? config.default
    : (config.models[ModelId.of(model)] ?? config.default);
}

async function set(
  model: string | null,
  value: number | false | null
): Promise<void> {
  if (
    model !== null &&
    (typeof model !== "string" || !/^[^/\s]+\/\S+$/.test(model))
  ) {
    throw new Error("Expected a provider/model id");
  }
  if (value === undefined) {
    throw new Error("Missing handoff percentage");
  }
  await PimSettings.update("autoHandoff", (current) => {
    const next = { ...current };
    if (model === null) {
      if (value === null) {
        delete next.default;
      } else {
        next.default = value;
      }
      return next;
    }
    const models = { ...current.models };
    if (value === null) {
      delete models[model];
    } else {
      models[model] = value;
    }
    next.models = models;
    return next;
  });
}

export const AutoHandoff = { settings, percent, set };
