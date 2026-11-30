#!/usr/bin/env bun
import { realpath } from "node:fs/promises";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { HostTerminal } from "../src/shared/HostTerminal.ts";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

async function findPiCli(): Promise<string> {
  const envCli = await resolveEnvPiCli();
  if (envCli) {
    return envCli;
  }

  // Prefer the bun-managed global install so `pi update` can self-update.
  // An npm/nvm-installed pi on PATH would fail self-update with
  // "pi cannot self-update this installation".
  const globalCli = resolveGlobalPiCli();
  if (globalCli) {
    return globalCli;
  }

  const pathCli = await resolvePathPiCli();
  if (pathCli) {
    return pathCli;
  }

  try {
    const pkgUrl = import.meta.resolve(`${PI_PACKAGE}/package.json`);
    return join(dirname(Bun.fileURLToPath(pkgUrl)), "dist/cli.js");
  } catch {
    throw new Error(
      `HD Agent could not locate ${PI_PACKAGE}.\n` +
        `Install Pi from https://pi.dev/docs/latest/quickstart, or set PIM_PI_CLI=/path/to/cli.js`
    );
  }
}

async function resolveEnvPiCli(): Promise<string | null> {
  const candidate = process.env["PIM_PI_CLI"]?.trim();
  if (!candidate) {
    return null;
  }
  return (await isFile(candidate)) ? candidate : null;
}

// HD Agent also installs a `pi` bin, so the first `pi` on PATH may be this launcher.
// Walk every PATH entry until one resolves into the real Pi package.
async function resolvePathPiCli(): Promise<string | null> {
  let searchDirs = (process.env["PATH"] ?? "").split(delimiter).filter(Boolean);

  while (searchDirs.length > 0) {
    const piBin = Bun.which("pi", { PATH: searchDirs.join(delimiter) });
    if (!piBin) {
      return null;
    }

    const cliPath = await piPackageCli(await resolveRealPath(piBin));
    if (cliPath) {
      return cliPath;
    }

    const skipped = resolve(dirname(piBin));
    const remaining = searchDirs.filter((dir) => resolve(dir) !== skipped);
    // Bail out instead of looping forever if the rejected bin's directory
    // cannot be traced back to a PATH entry.
    if (remaining.length === searchDirs.length) {
      return null;
    }
    searchDirs = remaining;
  }

  return null;
}

// pi's bin is the bundled `dist/bundle/cli.js`, but HD Agent's prototype
// patches target the unbundled modules, so run `dist/cli.js` from the same
// package instead.
async function piPackageCli(binPath: string): Promise<string | null> {
  let dir = dirname(binPath);
  for (let depth = 0; depth < 3; depth++) {
    try {
      const pkg = (await Bun.file(join(dir, "package.json")).json()) as {
        readonly name?: string;
      };
      if (pkg.name === PI_PACKAGE) {
        const cliPath = join(dir, "dist", "cli.js");
        return (await isFile(cliPath)) ? cliPath : null;
      }
    } catch {
      // No package.json at this level; keep walking up.
    }
    dir = dirname(dir);
  }
  return null;
}

async function resolveRealPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isFile();
  } catch {
    return false;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isDirectory();
  } catch {
    return false;
  }
}

function resolveGlobalPiCli(): string | null {
  const result = Bun.spawnSync({ cmd: ["bun", "pm", "-g", "bin"] });
  if (result.exitCode !== 0) {
    return null;
  }
  const binDir = result.stdout.toString().trim();
  if (!binDir) {
    return null;
  }
  const cliPath = join(
    binDir,
    "..",
    "install",
    "global",
    "node_modules",
    PI_PACKAGE,
    "dist",
    "cli.js"
  );
  return Bun.file(cliPath).size > 0 ? cliPath : null;
}

// Pi's jiti aliases only cover static imports. Dynamic `import()`s in
// extensions (and the modules they pull in) go through Bun's own resolver,
// which looks for pi in the extension's node_modules, and pi installs git
// packages with --omit=dev --omit=peer, so pi isn't there. NODE_PATH lets
// that lookup fall back to the running pi's packages.
function hostModuleDirs(piCli: string): string[] {
  const piPackageDir = dirname(dirname(resolve(piCli)));
  const dirs = [join(piPackageDir, "node_modules")];
  const segment = `${sep}node_modules${sep}`;
  const idx = piPackageDir.lastIndexOf(segment);
  if (idx >= 0) {
    dirs.push(piPackageDir.slice(0, idx + segment.length - 1));
  }
  return dirs;
}

const cliArgs = process.argv.slice(2);

// Pi's argparse rejects prompts beginning with `-` and doesn't honour `--`
// itself; do the split here and forward the prompt via pi's stdin instead.
const dashDashIdx = cliArgs.indexOf("--");
let promptViaStdin: string | undefined;
if (dashDashIdx >= 0) {
  promptViaStdin = cliArgs.slice(dashDashIdx + 1).join(" ");
  cliArgs.length = dashDashIdx;
}

// When launched inside an hd-agent repo (cwd has src/extensions), running
// with project resources enabled loads the live checkout's extensions, which
// is exactly what development wants but not what a user quickly answering a
// question inside this repo expects. The repo's .pi/settings.json already
// deduplicates the user-level hd-agent package, so --approve is safe; we
// just don't enable it implicitly. Skip project-local resources unless the
// user explicitly opts in with --approve/-a (which `bun dev` passes).
// An explicit --no-approve/-na is still honoured as-is.
const hasExplicitTrustFlag = cliArgs.some(
  (a) => a === "--approve" || a === "-a" || a === "--no-approve" || a === "-na"
);
if (
  !hasExplicitTrustFlag &&
  (await isDir(join(process.cwd(), "src/extensions")))
) {
  cliArgs.push("--no-approve");
}

const modeIdx = cliArgs.findIndex(
  (a) => a === "--mode" || a.startsWith("--mode=")
);
const mode =
  modeIdx >= 0
    ? cliArgs[modeIdx]!.includes("=")
      ? cliArgs[modeIdx]!.split("=")[1]
      : cliArgs[modeIdx + 1]
    : undefined;
if (mode === "telegram") {
  if (cliArgs.includes("--install")) {
    const { Supervisor } = await import("../src/telegram/Supervisor.ts");
    await Supervisor.install();
    process.exit(0);
  }
  if (cliArgs.includes("--uninstall")) {
    const { Supervisor } = await import("../src/telegram/Supervisor.ts");
    await Supervisor.uninstall();
    process.exit(0);
  }
  const { start } = await import("../src/telegram/index.ts");
  await start(cliArgs);
  process.exit(0);
}

// Bun always serves its builtin `undici` and ignores the npm package, so a
// Bun predating EnvHttpProxyAgent crashes pi at startup with an inscrutable
// "undefined is not a constructor". Fail with the actual fix instead.
try {
  const undici = (await import("undici")) as {
    readonly EnvHttpProxyAgent?: unknown;
  };
  if (typeof undici.EnvHttpProxyAgent !== "function") {
    throw new Error("missing EnvHttpProxyAgent");
  }
} catch {
  console.error(
    `HD Agent requires a newer Bun: Bun ${Bun.version} lacks undici.EnvHttpProxyAgent, which Pi's HTTP stack needs.\n` +
      `Fix: run "bun upgrade" (or upgrade Bun via your package manager), then run hd-agent again.`
  );
  process.exit(1);
}

const piCli = await findPiCli();
const startupRenderPreload = join(import.meta.dir, "startup-render.ts");
const childEnv: NodeJS.ProcessEnv = {
  ...process.env,
  AMP_PI_CLI: piCli,
  NODE_PATH: [...hostModuleDirs(piCli), process.env["NODE_PATH"]]
    .filter(Boolean)
    .join(delimiter),
};
if (childEnv["HERDR_ENV"] === "1" && !childEnv["HERDR_AGENT"]) {
  childEnv["HERDR_AGENT"] = "pi";
}
// Without OSC 8, pi prints Markdown links as `text (url)` and leaves clicking
// to the terminal's own URL detection, which stops at the wrap and swallows
// the closing parenthesis. An explicit PI_HYPERLINKS still wins.
if (
  childEnv["PI_HYPERLINKS"] === undefined &&
  HostTerminal.isOrcaOrHerdr(childEnv)
) {
  childEnv["PI_HYPERLINKS"] = "1";
}
// Orca and Herdr route OSC 52 to the user's machine, but pi only adds it when
// it detects SSH or no display, so attached from elsewhere "Copied!" reached
// only the host's clipboard. An explicit PI_CLIPBOARD_OSC52 still wins.
if (
  childEnv["PI_CLIPBOARD_OSC52"] === undefined &&
  HostTerminal.isOrcaOrHerdr(childEnv)
) {
  childEnv["PI_CLIPBOARD_OSC52"] = "1";
}
const proc = Bun.spawn({
  cmd: [process.execPath, "--preload", startupRenderPreload, piCli, ...cliArgs],
  stdio: [
    promptViaStdin === undefined ? "inherit" : "pipe",
    "inherit",
    "inherit",
  ],
  env: childEnv,
});
if (promptViaStdin !== undefined && proc.stdin) {
  proc.stdin.write(promptViaStdin);
  proc.stdin.end();
}
// Forward shutdown signals so pi's bash subtrees aren't orphaned on the host.
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.once(sig, () => {
    try {
      proc.kill(sig);
    } catch {}
  });
}
const exitCode = await proc.exited;
const signalCode = proc.signalCode as NodeJS.Signals | null;
if (signalCode) {
  process.kill(process.pid, signalCode);
} else {
  process.exit(exitCode ?? 0);
}
