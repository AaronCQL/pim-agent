import { createEffect, createMemo, createSignal, For, Show } from "solid-js";

import type { ModelCatalogue, SessionStore } from "../session/SessionStore";
import { CHIP_GROUP, CHIP_SEGMENT } from "../ui/classes";
import { Menu, type MenuOption } from "../ui/Menu";
import { Modal } from "../ui/Modal";
import { Section } from "../ui/Section";

const FOLLOW = { value: "", label: "Inherit" } satisfies MenuOption;
const NO_BACKUP = { value: "", label: "No backup" } satisfies MenuOption;

type Threshold = number | false | null;

function HandoffRow(props: {
  readonly name: string;
  readonly value: Threshold;
  readonly onChange: (value: Threshold) => Promise<void>;
  readonly inherit?: number | false;
}) {
  const percent = () =>
    typeof props.value === "number" ? String(props.value) : "";
  const [failed, setFailed] = createSignal(false);
  const save = async (value: Threshold, field?: HTMLInputElement) => {
    setFailed(false);
    try {
      await props.onChange(value);
    } catch {
      if (field) {
        field.value = percent();
      }
      setFailed(true);
    }
  };
  const segment = `${CHIP_SEGMENT} first:rounded-l-lg [&[aria-pressed=true]]:bg-neutral-700 [&[aria-pressed=true]]:text-neutral-50`;
  return (
    <>
      <div class="flex items-center justify-between gap-2 text-sm">
        <span class="truncate" title={props.name}>
          {props.name}
        </span>
        <div
          role="group"
          aria-label={props.name}
          class={`${CHIP_GROUP} shrink-0`}
        >
          <Show when={props.inherit !== undefined}>
            <button
              type="button"
              class={segment}
              aria-pressed={props.value === null ? "true" : "false"}
              onClick={() => void save(null)}
            >
              Inherit
            </button>
          </Show>
          <button
            type="button"
            class={segment}
            aria-pressed={props.value === false ? "true" : "false"}
            onClick={() => void save(false)}
          >
            Off
          </button>
          <label
            class={`flex h-8 items-center rounded-r-lg px-2 focus-within:ring-1 focus-within:ring-neutral-500 ${percent() ? "bg-neutral-700 text-neutral-50" : ""}`}
          >
            <input
              type="number"
              inputmode="numeric"
              min="1"
              max="99"
              aria-label={`${props.name} handoff percentage`}
              class="w-11 bg-transparent text-right outline-none placeholder:text-neutral-500"
              value={percent()}
              placeholder={
                props.value === null && props.inherit
                  ? String(props.inherit)
                  : "–"
              }
              onKeyDown={(event: KeyboardEvent) => {
                if (event.key === "Enter") {
                  (event.currentTarget as HTMLInputElement).blur();
                }
              }}
              onChange={(event: Event) => {
                const field = event.currentTarget as HTMLInputElement;
                const value = Number(field.value);
                if (Number.isInteger(value) && value >= 1 && value <= 99) {
                  void save(value, field);
                } else {
                  field.value = percent();
                }
              }}
            />
            %
          </label>
        </div>
      </div>
      <Show when={failed()}>
        <p role="alert" class="text-sm text-rose-400">
          Could not save the handoff setting for {props.name}.
        </p>
      </Show>
    </>
  );
}

/** The main agent's model and effort, and the ones its subagents run on. */
export function ModelModal(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly store: SessionStore;
}) {
  const [catalogue, setCatalogue] = createSignal<ModelCatalogue>({
    models: [],
    thinkingLevels: [],
  });
  createEffect(
    () => props.open,
    (open) => {
      if (open) {
        void props.store.listModels().then(setCatalogue);
      }
    }
  );

  const state = () => props.store.state;
  const handoffModels = createMemo(() => [
    ...new Set(
      [state().model, state().subagentModel, state().subagentBackup].filter(
        Boolean
      )
    ),
  ]);
  const saveHandoff = async (model: string | null, value: Threshold) => {
    await props.store.setAutoHandoff(model, value);
    setCatalogue(await props.store.listModels());
  };
  const models = createMemo<readonly MenuOption[]>(() =>
    catalogue().models.map(({ id, label, provider }) => ({
      value: id,
      label,
      tag: provider,
    }))
  );
  const levelsOf = (model: string): readonly MenuOption[] =>
    (
      catalogue().models.find(({ id }) => id === model)?.thinkingLevels ??
      catalogue().thinkingLevels
    ).map((level) => ({ value: level, label: level }));
  const levels = createMemo(() => levelsOf(state().model));
  const subagentModels = createMemo(() => [FOLLOW, ...models()]);
  const backups = createMemo(() => [NO_BACKUP, ...models()]);
  const subagentLevels = createMemo(() => [
    FOLLOW,
    ...levelsOf(state().subagentModel || state().model),
  ]);

  return (
    <Modal
      open={props.open}
      onClose={props.onClose}
      label="Select Model"
      size="narrow"
      header={<div class="font-bold leading-[--line]">Select Model</div>}
    >
      <Show when={props.open}>
        <div class="min-h-0 space-y-[calc(var(--line)*1.5)] overflow-y-auto p-3">
          <Section title="Main agent">
            <div class="flex flex-wrap gap-2">
              <Menu
                label={state().modelLabel}
                title="Model"
                icon="i-griddy-icons:robot"
                shape="chip"
                place="below"
                search="Search models"
                value={state().model}
                options={models()}
                onSelect={(id) => {
                  void props.store.setModel(id);
                }}
              />
              <Menu
                label={state().thinking}
                title="Effort"
                icon="i-griddy-icons:lightbulb-on"
                shape="chip"
                place="below"
                value={state().thinking}
                options={levels()}
                onSelect={(level) => {
                  void props.store.setThinking(level);
                }}
              />
            </div>
          </Section>

          <Section title="Subagents">
            <div class="flex flex-wrap gap-2">
              <Menu
                title="Subagent model"
                icon="i-griddy-icons:robot"
                shape="chip"
                place="below"
                search="Search models"
                value={state().subagentModel}
                options={subagentModels()}
                onSelect={(id) => {
                  void props.store.setSubagent({ model: id || null });
                }}
              />
              <Menu
                title="Subagent effort"
                icon="i-griddy-icons:lightbulb-on"
                shape="chip"
                place="below"
                value={state().subagentThinking}
                options={subagentLevels()}
                onSelect={(level) => {
                  void props.store.setSubagent({ thinking: level || null });
                }}
              />
            </div>
            <div class="flex items-center gap-2">
              <span class="text-sm text-neutral-500">
                On error, continue on
              </span>
              <Menu
                title="Subagent backup"
                icon="i-griddy-icons:shield"
                shape="chip"
                place="below"
                search="Search models"
                value={state().subagentBackup}
                options={backups()}
                onSelect={(id) => {
                  void props.store.setSubagent({ backup: id || null });
                }}
              />
            </div>
          </Section>
          <Show when={catalogue().autoHandoff}>
            {(settings) => (
              <Section title="Auto-handoff">
                <p class="text-sm text-neutral-500">
                  Context used before handoff (1–99%). Saved across sessions.
                </p>
                <HandoffRow
                  name="Default"
                  value={settings().default}
                  onChange={(value) => saveHandoff(null, value)}
                />
                <For each={handoffModels()}>
                  {(model) => (
                    <HandoffRow
                      name={model}
                      value={settings().models[model] ?? null}
                      inherit={settings().default}
                      onChange={(value) => saveHandoff(model, value)}
                    />
                  )}
                </For>
              </Section>
            )}
          </Show>
        </div>
      </Show>
    </Modal>
  );
}
