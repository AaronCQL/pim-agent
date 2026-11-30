import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import {
  analyzePushArgs,
  classifyGitCommands,
  commandMayMoveHead,
} from "./gitparse";

type GuardConfig = {
  readonly enabled: boolean;
  readonly protectedBranches: readonly string[];
};

const DEFAULT_CONFIG: GuardConfig = {
  enabled: true,
  protectedBranches: ["main", "master"],
};

async function loadConfig(cwd: string): Promise<GuardConfig> {
  try {
    const file = Bun.file(join(cwd, ".pi", "guard.json"));
    if (!(await file.exists())) {
      return DEFAULT_CONFIG;
    }
    const parsed = (await file.json()) as {
      enabled?: unknown;
      protectedBranches?: unknown;
    };
    return {
      enabled: parsed.enabled !== false,
      protectedBranches:
        Array.isArray(parsed.protectedBranches) &&
        parsed.protectedBranches.every((b) => typeof b === "string")
          ? (parsed.protectedBranches as string[])
          : DEFAULT_CONFIG.protectedBranches,
    };
  } catch {
    // Fall through to defaults — a broken config must not break sessions.
    return DEFAULT_CONFIG;
  }
}

async function readHead(cwd: string): Promise<string | null> {
  try {
    const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd });
    if (proc.exitCode !== 0) {
      return null;
    }
    return proc.stdout.toString().trim() || null;
  } catch {
    return null;
  }
}

async function readCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const proc = Bun.spawnSync(["git", "branch", "--show-current"], {
      cwd,
    });
    if (proc.exitCode !== 0) {
      return null;
    }
    return proc.stdout.toString().trim() || null;
  } catch {
    return null;
  }
}

export default function guardExtension(pi: ExtensionAPI): void {
  let config: GuardConfig = DEFAULT_CONFIG;
  let cwd = process.cwd();
  let knownHead: string | null = null;
  let tracking = false;
  // Session-level toggle so a user can override the guard without touching
  // config files (e.g. a solo repo that intentionally pushes to main).
  let sessionEnabled = true;
  // HEAD shas the user was already warned about once this session. The first
  // block forces the agent to inspect `git log`; after that the same
  // divergence is let through so work can continue deliberately.
  const alertedHeads = new Set<string>();

  pi.on("session_start", async (_event, ctx) => {
    cwd = ctx.cwd;
    config = await loadConfig(ctx.cwd);
    knownHead = await readHead(ctx.cwd);
    tracking = knownHead !== null;
    alertedHeads.clear();
    sessionEnabled = true;
  });

  const blockResult = (reason: string, escapeHint = true) => ({
    block: true as const,
    reason: escapeHint
      ? `${reason} If this is intentional, the user (not you) can run /guard off to disable these checks for this session.`
      : reason,
  });

  pi.on("tool_call", async (event, _ctx) => {
    if (
      event.toolName !== "bash" ||
      !tracking ||
      !config.enabled ||
      !sessionEnabled
    ) {
      return undefined;
    }
    const command = String(event.input.command ?? "");
    const gitCommands = classifyGitCommands(command);
    if (gitCommands.length === 0) {
      return undefined;
    }

    const currentHead = await readHead(cwd);
    const diverged =
      knownHead !== null && currentHead !== null && currentHead !== knownHead;

    for (const git of gitCommands) {
      if (git.kind === "push") {
        const analysis = analyzePushArgs(git.args);

        if (analysis.noVerify) {
          return blockResult(
            "git push --no-verify is blocked: bypassing pre-push hooks skips the safety checks they enforce. Push without it."
          );
        }
        if (analysis.mirror) {
          return blockResult(
            "git push --mirror is blocked: it overwrites every remote ref including protected branches. Push the specific branch instead."
          );
        }

        if (analysis.targets !== null) {
          if (analysis.targets.length === 0) {
            // Bare `git push` (or remote-only): publishes whatever branch
            // HEAD is on right now.
            const branch = await readCurrentBranch(cwd);
            if (branch && config.protectedBranches.includes(branch)) {
              return blockResult(
                `Bare git push would publish protected branch "${branch}". Create a feature branch, push it, and open a pull request instead.`
              );
            }
          } else {
            for (const target of analysis.targets) {
              if (!config.protectedBranches.includes(target.ref)) {
                continue;
              }
              if (target.deletion) {
                return blockResult(
                  `Deleting protected branch "${target.ref}" on the remote is blocked.`
                );
              }
              return blockResult(
                `Pushing to protected branch "${target.ref}" is blocked: damage to a shared remote cannot be undone locally. Create a feature branch, push it, and open a pull request instead.`
              );
            }
          }

          // Any push publishes commits — if HEAD moved outside this session,
          // those unseen commits are exactly what would go out.
          if (diverged && !alertedHeads.has(currentHead!)) {
            alertedHeads.add(currentHead!);
            return blockResult(
              `HEAD moved to ${currentHead!.slice(0, 8)} outside this session — another session or process committed here. Inspect \`git log --oneline -10\` to confirm the new commits are safe to publish, then retry the push.`,
              false
            );
          }
        }
      }

      if (
        git.kind === "commit" &&
        diverged &&
        !alertedHeads.has(currentHead!)
      ) {
        alertedHeads.add(currentHead!);
        return blockResult(
          `HEAD moved to ${currentHead!.slice(0, 8)} outside this session — another session or process committed on this branch. Inspect \`git log --oneline -10\` and \`git status\` before continuing, then retry.`,
          false
        );
      }
    }

    return undefined;
  });

  pi.on("tool_result", async (event, _ctx) => {
    if (event.toolName !== "bash" || event.isError || !tracking) {
      return undefined;
    }
    const input = event.input as { command?: string };
    if (input.command && commandMayMoveHead(input.command)) {
      knownHead = await readHead(cwd);
    }
    return undefined;
  });

  pi.registerCommand("guard", {
    description:
      "Show guard state, or toggle it for this session: /guard [on|off]",
    handler: async (args, ctx: ExtensionContext) => {
      const toggle = args.trim().toLowerCase();
      if (toggle === "on") {
        sessionEnabled = true;
      } else if (toggle === "off") {
        sessionEnabled = false;
      }
      const active = config.enabled && sessionEnabled;
      const currentHead = await readHead(cwd);
      const lines = [
        `guard: ${active ? "on" : "off"}${!config.enabled ? " (disabled in .pi/guard.json)" : ""}`,
        `protected branches: ${config.protectedBranches.join(", ") || "(none)"}`,
        `tracked HEAD: ${knownHead?.slice(0, 8) ?? "(not a git repo)"}`,
        `current HEAD: ${currentHead?.slice(0, 8) ?? "(not a git repo)"}`,
        `diverged: ${knownHead !== null && currentHead !== knownHead}`,
      ];
      if (ctx.hasUI) {
        ctx.ui.notify(lines.join("\n"), "info");
      } else {
        console.log(lines.join("\n"));
      }
    },
  });
}
