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
  // Remotes whose protected branches are actually guarded. Absent means
  // every remote — the safe default for single-remote repos. Fork setups
  // list the shared remote here ("upstream") so syncing the personal fork
  // ("origin") is not blocked.
  readonly protectedRemotes: readonly string[] | undefined;
};

const DEFAULT_CONFIG: GuardConfig = {
  enabled: true,
  protectedBranches: ["main", "master"],
  protectedRemotes: undefined,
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
    const remotes = (parsed as { protectedRemotes?: unknown }).protectedRemotes;
    return {
      enabled: parsed.enabled !== false,
      protectedBranches:
        Array.isArray(parsed.protectedBranches) &&
        parsed.protectedBranches.every((b) => typeof b === "string")
          ? (parsed.protectedBranches as string[])
          : DEFAULT_CONFIG.protectedBranches,
      protectedRemotes:
        Array.isArray(remotes) && remotes.every((r) => typeof r === "string")
          ? (remotes as string[])
          : undefined,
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

// The remote a bare `git push` would use: branch.pushRemote, then
// branch.<name>.remote, then remote.pushDefault, falling back to "origin"
// — the same precedence git itself applies.
async function readPushRemote(cwd: string): Promise<string> {
  try {
    const proc = Bun.spawnSync(
      ["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{push}"],
      { cwd }
    );
    if (proc.exitCode === 0) {
      const ref = proc.stdout.toString().trim();
      const match = /^refs\/remotes\/([^/]+)\//.exec(ref);
      if (match) {
        return match[1]!;
      }
    }
  } catch {
    // Fall through.
  }
  try {
    const branch = await readCurrentBranch(cwd);
    if (branch) {
      const proc = Bun.spawnSync(["git", "config", `branch.${branch}.remote`], {
        cwd,
      });
      const remote = proc.stdout.toString().trim();
      if (proc.exitCode === 0 && remote) {
        return remote;
      }
    }
  } catch {
    // Fall through.
  }
  return "origin";
}

function remoteIsProtected(
  remote: string | null | undefined,
  config: GuardConfig
): boolean {
  if (config.protectedRemotes === undefined) {
    return true;
  }
  if (typeof remote !== "string" || remote.length === 0) {
    // An unresolvable or missing remote must not throw — throwing inside a
    // tool_call handler propagates as an uncaught error. Treating it as
    // protected keeps the safe default without crashing the session.
    return true;
  }
  // Pushes to raw URLs can point anywhere, so they keep full protection
  // even when named remotes are scoped.
  if (remote.includes("/") || remote.includes(":")) {
    return true;
  }
  return config.protectedRemotes.includes(remote);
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
          // Bare pushes (no positional remote) resolve through the branch's
          // push configuration, matching git's own precedence.
          const effectiveRemote =
            analysis.remote !== null
              ? analysis.remote
              : await readPushRemote(cwd);
          const guardApplies = remoteIsProtected(effectiveRemote, config);
          if (analysis.targets.length === 0) {
            // Bare `git push` (or remote-only): publishes whatever branch
            // HEAD is on right now.
            const branch = await readCurrentBranch(cwd);
            if (
              guardApplies &&
              branch &&
              config.protectedBranches.includes(branch)
            ) {
              return blockResult(
                `Bare git push would publish protected branch "${branch}" to ${effectiveRemote}. Create a feature branch, push it, and open a pull request instead.`
              );
            }
          } else if (guardApplies) {
            for (const target of analysis.targets) {
              if (!config.protectedBranches.includes(target.ref)) {
                continue;
              }
              if (target.deletion) {
                return blockResult(
                  `Deleting protected branch "${target.ref}" on ${effectiveRemote} is blocked.`
                );
              }
              return blockResult(
                `Pushing to protected branch "${target.ref}" on ${effectiveRemote} is blocked: damage to a shared remote cannot be undone locally. Create a feature branch, push it, and open a pull request instead.`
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
        `protected remotes: ${config.protectedRemotes?.join(", ") ?? "all"}`,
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
