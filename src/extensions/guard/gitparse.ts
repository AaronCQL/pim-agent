// Pure parsing helpers for the guard extension. No I/O — everything here is
// string in, verdict out, so tests can cover the shell edge cases directly.

// Splits a shell command into pipeline/chain segments at top-level `;`,
// `&&`, `||` and `|` operators, honoring single/double quotes and backslash
// escapes. Segment contents stay quoted — tokenize() strips quotes later.
export function splitShellSegments(command: string): readonly string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === null && ch === "\\") {
      current += ch + (command[i + 1] ?? "");
      i++;
      continue;
    }
    if (quote === null && (ch === "'" || ch === '"')) {
      quote = ch;
      current += ch;
      continue;
    }
    if (quote === ch) {
      quote = null;
      current += ch;
      continue;
    }
    if (quote !== null) {
      current += ch;
      continue;
    }
    if (ch === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === "|") {
      segments.push(current);
      current = "";
      if (command[i + 1] === "|") {
        i++;
      }
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter(Boolean);
}

// Splits one shell segment into tokens, stripping quotes and applying
// backslash escapes. Redirections keep their operator prefix (`>file`)
// and are filtered by callers that only care about argv.
export function tokenize(segment: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasContent = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote !== "'" && ch === "\\") {
      const next = segment[i + 1];
      if (next !== undefined) {
        current += next;
        hasContent = true;
        i++;
      }
      continue;
    }
    if (quote === null && (ch === "'" || ch === '"')) {
      quote = ch;
      hasContent = true;
      continue;
    }
    if (quote === ch) {
      quote = null;
      continue;
    }
    if (quote === null && /\s/.test(ch)) {
      if (hasContent) {
        tokens.push(current);
        current = "";
        hasContent = false;
      }
      continue;
    }
    current += ch;
    hasContent = true;
  }
  if (hasContent) {
    tokens.push(current);
  }
  return tokens;
}

// Global git flags that consume the following token as their value.
const GIT_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

export type GitInvocation = {
  readonly subcommand: string;
  readonly args: readonly string[];
};

// Extracts the git subcommand and its arguments from one token list, or null
// when the tokens are not a git invocation. Leading VAR=value assignments
// are skipped.
export function extractGitInvocation(
  tokens: readonly string[]
): GitInvocation | null {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) {
    i++;
  }
  if (tokens[i] !== "git") {
    return null;
  }
  i++;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (GIT_VALUE_FLAGS.has(token)) {
      i += 2;
      continue;
    }
    if (token.startsWith("--git-dir=") || token.startsWith("--work-tree=")) {
      i++;
      continue;
    }
    if (
      token === "--no-pager" ||
      token === "--paginate" ||
      token === "-P" ||
      token === "--no-replace-objects" ||
      token === "--bare" ||
      token === "--literal-pathspecs"
    ) {
      i++;
      continue;
    }
    if (token.startsWith("-")) {
      // Unknown global flag — bail out rather than guess its arity.
      return null;
    }
    return { subcommand: token, args: tokens.slice(i + 1) };
  }
  return null;
}

export type PushTarget = {
  readonly ref: string;
  readonly deletion: boolean;
};

export type PushAnalysis = {
  readonly force: boolean;
  readonly mirror: boolean;
  readonly noVerify: boolean;
  readonly delete: boolean;
  // The remote positional exactly as typed ("origin", "upstream", a URL),
  // or null for a bare `git push` — callers resolve the effective remote
  // for those from the current branch's upstream configuration.
  readonly remote: string | null;
  // None when positional parsing was ambiguous — callers must not block.
  readonly targets: readonly PushTarget[] | null;
};

const PUSH_VALUE_FLAGS = new Set([
  "--repo",
  "--receive-pack",
  "--exec",
  "--push-option",
  "-o",
  "--signed",
]);

function stripRefsHeads(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

// Parses `git push` arguments into the branches that would be written on the
// remote. Returns null targets when the shape is unusual enough that
// blocking on it would risk false positives.
export function analyzePushArgs(args: readonly string[]): PushAnalysis {
  const positionals: string[] = [];
  let force = false;
  let mirror = false;
  let noVerify = false;
  let deletion = false;
  let ambiguous = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (PUSH_VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("--push-option=") || token.startsWith("--repo=")) {
      continue;
    }
    if (
      token === "-f" ||
      token === "--force" ||
      token.startsWith("--force-with-lease")
    ) {
      force = true;
      continue;
    }
    if (token === "--mirror") {
      mirror = true;
      continue;
    }
    if (token === "--no-verify") {
      noVerify = true;
      continue;
    }
    if (token === "-d" || token === "--delete") {
      deletion = true;
      continue;
    }
    if (
      token === "-u" ||
      token === "--set-upstream" ||
      token === "-q" ||
      token === "--quiet" ||
      token === "-v" ||
      token === "--verbose" ||
      token === "-n" ||
      token === "--dry-run" ||
      token === "--porcelain" ||
      token === "--verify" ||
      token === "--progress" ||
      token === "--no-progress" ||
      token === "-4" ||
      token === "--ipv4" ||
      token === "-6" ||
      token === "--ipv6" ||
      token === "--no-thin"
    ) {
      continue;
    }
    if (
      token === "--all" ||
      token === "--tags" ||
      token === "--follow-tags" ||
      token === "--atomic" ||
      token === "--no-atomic" ||
      token === "--prune" ||
      token === "-f"
    ) {
      continue;
    }
    if (token.startsWith("-")) {
      ambiguous = true;
      continue;
    }
    positionals.push(token);
  }
  const remote = positionals[0] ?? null;
  if (ambiguous) {
    return { force, mirror, noVerify, delete: deletion, remote, targets: null };
  }
  const refspecs = positionals.slice(1);
  const targets: PushTarget[] = [];
  for (const raw of refspecs) {
    const refspec = raw.startsWith("+") ? raw.slice(1) : raw;
    const colon = refspec.indexOf(":");
    if (colon === -1) {
      targets.push({ ref: stripRefsHeads(refspec), deletion });
      continue;
    }
    const source = refspec.slice(0, colon);
    const dest = refspec.slice(colon + 1);
    if (!dest) {
      // `git push origin main:` — malformed; ignore rather than guess.
      continue;
    }
    targets.push({
      ref: stripRefsHeads(dest),
      deletion: deletion || !source,
    });
  }
  return { force, mirror, noVerify, delete: deletion, remote, targets };
}

const HEAD_MUTATING =
  /\bgit\s+(?:-[A-Za-z]\s+\S+\s+|-{1,2}[a-z-]+(?:=\S+)?\s+)*(?:commit|merge|rebase|cherry-pick|revert|reset|checkout|switch|pull|am|stash|bisect|worktree)\b/;

// Whether any segment of the command is a git invocation that can move HEAD.
// Used to re-sync the guard's known HEAD after successful execution.
export function commandMayMoveHead(command: string): boolean {
  return HEAD_MUTATING.test(command);
}

export type GitCommand =
  | { readonly kind: "push"; readonly args: readonly string[] }
  | { readonly kind: "commit" }
  | { readonly kind: "other" };

// Classifies every git invocation inside a shell command string.
export function classifyGitCommands(command: string): readonly GitCommand[] {
  const results: GitCommand[] = [];
  for (const segment of splitShellSegments(command)) {
    const tokens = tokenize(segment).filter(
      (token) => !/^\d*(>>?|<)/.test(token)
    );
    const invocation = extractGitInvocation(tokens);
    if (!invocation) {
      continue;
    }
    if (invocation.subcommand === "push") {
      results.push({ kind: "push", args: invocation.args });
    } else if (invocation.subcommand === "commit") {
      results.push({ kind: "commit" });
    } else {
      results.push({ kind: "other" });
    }
  }
  return results;
}
