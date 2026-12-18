import type {
  ExtensionAPI,
  ExtensionFactory,
  InlineExtension,
} from "@earendil-works/pi-coding-agent";

import { JobSession } from "../jobs/JobSession";
import type { Jobs } from "../jobs/Jobs";
import { Sleep } from "../jobs/Sleep";
import {
  ExtensionToggles,
  type PimExtensionName,
} from "../shared/ExtensionToggles";
import type { Surface } from "../shared/Surface";
import applyPatch from "./apply-patch/index";
import { BashReconcile } from "./bash/BashReconcile";
import bash from "./bash/index";
import edit from "./edit/index";
import glob from "./glob/index";
import grep from "./grep/index";
import handoff from "./handoff/index";
import read from "./read/index";
import subagent from "./subagent/index";
import { SubagentReconcile } from "./subagent/SubagentReconcile";
import systemPrompt from "./system-prompt/index";
import todo from "./todo/index";
import webFetch from "./web-fetch/index";
import webSearch from "./web-search/index";
import write from "./write/index";

export type PimInlineExtension = {
  readonly name: PimExtensionName | "_jobs";
  readonly factory: ExtensionFactory;
  readonly hidden?: boolean;
};

export type CoreExtensionOptions = {
  /** Background jobs; omit for synchronous tools (print mode). Children get no subagent extension at all. */
  readonly jobs?: Jobs;
};

// Listed explicitly so the published package needs no directory scan.
function list(
  surface?: Surface,
  options: CoreExtensionOptions = {}
): readonly PimInlineExtension[] {
  const { jobs } = options;
  return [
    { name: "apply-patch", factory: applyPatch },
    { name: "bash", factory: (pi) => bash(pi, jobs) },
    { name: "edit", factory: edit },
    { name: "glob", factory: glob },
    { name: "grep", factory: grep },
    { name: "handoff", factory: handoff },
    { name: "read", factory: read },
    ...(jobs === undefined
      ? []
      : [
          {
            name: "_jobs" as const,
            hidden: true,
            factory: (pi: ExtensionAPI) => {
              JobSession.extension(jobs, [SubagentReconcile, BashReconcile])(
                pi
              );
              Sleep.register(pi, jobs);
            },
          },
        ]),
    { name: "subagent", factory: subagent(options) },
    { name: "system-prompt", factory: systemPrompt(surface) },
    { name: "todo", factory: todo },
    { name: "web-fetch", factory: webFetch },
    { name: "web-search", factory: webSearch },
    { name: "write", factory: write },
  ];
}

function gate(extension: PimInlineExtension): InlineExtension {
  return {
    ...extension,
    factory: ExtensionToggles.gate(extension.name, extension.factory),
  };
}

function gated(
  surface?: Surface,
  options: CoreExtensionOptions = {}
): InlineExtension[] {
  return list(surface, options).map(gate);
}

export const CoreExtensions = { list, gate, gated };
