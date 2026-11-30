// Mechanical loop detection, modeled on pydantic-ai's DetectLoops and
// qwen-code's loopDetectionService. Zero LLM: loops are structural patterns in
// the tool-call stream, not a judgement call. The expensive failure mode this
// targets is an agent re-issuing the same failing call (Microsoft's
// TokenEconomizer profiling found 17% of failed tasks burn 32% of spend).
//
// Detection is a pure function of recent history — no escalation state. If a
// blocked call is retried and the result finally differs (the fix worked),
// detection simply stops firing. If it's retried with the same outcome, the
// same evidence is still in the window and the block fires again, at zero
// execution cost.
//
// Deliberately absent: outcome-blind repetition counting. A command rerun
// verbatim after a fix is the *correct* move, and no mechanical signal
// separates it from a pointless poll — so only same-outcome repetition is
// vetoed.

export type DetectorConfig = {
  // How many recent top-level calls are examined.
  readonly windowSize: number;
  // Same call, same outcome this many times inside the window = a loop.
  readonly repeatedResultThreshold: number;
};

export const DEFAULT_DETECTOR_CONFIG: DetectorConfig = {
  windowSize: 10,
  repeatedResultThreshold: 3,
};

export type LoopKind = "repeated_result";

export type LoopDetection = {
  readonly kind: LoopKind;
  readonly toolName: string;
  readonly occurrences: number;
};

type CallRecord = {
  readonly key: string;
  readonly toolName: string;
  readonly resultSig: string | null;
};

// JSON.stringify with object keys sorted recursively, so {a:1,b:2} and
// {b:2,a:1} are the same call. Arrays keep order — argument order matters.
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (k) =>
        `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`
    );
  return `{${entries.join(",")}}`;
}

export function callKey(toolName: string, input: unknown): string {
  return `${toolName} ${canonicalize(input)}`;
}

// The result signature deliberately uses only the first chunk of text:
// results that differ at all almost always differ early, and keeping full
// text in memory for every call is what we're trying to avoid. isError is
// part of the signature because succeeding after failing is progress.
export function resultSignature(
  isError: boolean,
  content: ReadonlyArray<{ type: string; text?: string }>
): string {
  const texts = content
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
  return `${isError ? "err" : "ok"}:${texts.slice(0, 2000)}`;
}

export class LoopDetector {
  private readonly config: DetectorConfig;
  private readonly recent: CallRecord[] = [];
  // Keys already reported while still inside the window. The tool-result
  // annotation fires on every repeat (it's the in-context signal to the
  // model), but the user-facing notify should fire once per loop, not once
  // per repetition.
  private readonly reportedKeys = new Set<string>();

  constructor(config: DetectorConfig = DEFAULT_DETECTOR_CONFIG) {
    this.config = config;
  }

  recordResult(toolName: string, input: unknown, sig: string): void {
    this.push({ key: callKey(toolName, input), toolName, resultSig: sig });
  }

  private push(record: CallRecord): void {
    this.recent.push(record);
    if (this.recent.length > this.config.windowSize) {
      const evicted = this.recent.shift();
      if (evicted && !this.recent.some((r) => r.key === evicted.key)) {
        this.reportedKeys.delete(evicted.key);
      }
    }
  }

  // True the first time this key is reported inside the current window.
  shouldNotifyUser(toolName: string, input: unknown): boolean {
    const key = callKey(toolName, input);
    if (this.reportedKeys.has(key)) {
      return false;
    }
    this.reportedKeys.add(key);
    return true;
  }

  // Inspect a call that just executed (already recorded) against recent
  // history. Returns null when the call looks like progress.
  detectAfterResult(toolName: string, input: unknown): LoopDetection | null {
    const key = callKey(toolName, input);
    const occurrences = this.recent.filter((r) => r.key === key);

    const withResult = occurrences.filter((r) => r.resultSig !== null);
    if (withResult.length >= this.config.repeatedResultThreshold) {
      const tail = withResult.slice(-this.config.repeatedResultThreshold);
      const firstSig = tail[0]?.resultSig;
      if (
        firstSig !== undefined &&
        tail.every((r) => r.resultSig === firstSig)
      ) {
        return {
          kind: "repeated_result",
          toolName,
          occurrences: withResult.length,
        };
      }
    }

    return null;
  }

  reset(): void {
    this.recent.length = 0;
    this.reportedKeys.clear();
  }
}
