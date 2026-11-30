import { describe, expect, test } from "bun:test";
import {
  DEFAULT_DETECTOR_CONFIG,
  LoopDetector,
  callKey,
  resultSignature,
} from "./detector";

function textResult(text: string, isError = false) {
  return [{ type: "text", text }].map((part) => ({
    type: part.type,
    text: part.text,
  }));
}

describe("callKey", () => {
  test("object key order does not matter", () => {
    expect(callKey("bash", { a: 1, b: 2 })).toBe(
      callKey("bash", { b: 2, a: 1 })
    );
  });

  test("array order does matter", () => {
    expect(callKey("bash", { a: [1, 2] })).not.toBe(
      callKey("bash", { a: [2, 1] })
    );
  });

  test("different tools never collide", () => {
    expect(callKey("bash", { x: 1 })).not.toBe(callKey("read", { x: 1 }));
  });
});

describe("resultSignature", () => {
  test("error flag is part of the signature", () => {
    expect(resultSignature(true, textResult("same"))).not.toBe(
      resultSignature(false, textResult("same"))
    );
  });
});

describe("LoopDetector", () => {
  test("no detection below thresholds", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    expect(d.detectAfterResult("bash", input)).toBeNull();
  });

  test("detects same call + same result at threshold", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.repeatedResultThreshold; i++) {
      d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    }
    const detection = d.detectAfterResult("bash", input);
    expect(detection?.kind).toBe("repeated_result");
    expect(detection?.toolName).toBe("bash");
  });

  test("no detection when results differ across repeats — that is progress", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    d.recordResult("bash", input, resultSignature(true, textResult("fails 3")));
    d.recordResult("bash", input, resultSignature(true, textResult("fails 2")));
    d.recordResult("bash", input, resultSignature(true, textResult("fails 1")));
    expect(d.detectAfterResult("bash", input)).toBeNull();
  });

  test("no detection when a fixed test passes after identical failures", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.repeatedResultThreshold; i++) {
      d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    }
    // The agent fixes the code and the same command now passes — outcomes
    // differ across the repeats, so no loop.
    d.recordResult("bash", input, resultSignature(false, textResult("passes")));
    expect(d.detectAfterResult("bash", input)).toBeNull();
  });

  test("keeps detecting while the same outcome keeps repeating", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    for (
      let i = 0;
      i < DEFAULT_DETECTOR_CONFIG.repeatedResultThreshold + 2;
      i++
    ) {
      d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    }
    expect(d.detectAfterResult("bash", input)?.kind).toBe("repeated_result");
  });

  test("user notify fires once per loop, not per repetition", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    // Production order: results accumulate, detection fires, then notify is
    // consulted — so the key always has records inside the window.
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.repeatedResultThreshold; i++) {
      d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    }
    expect(d.shouldNotifyUser("bash", input)).toBe(true);
    expect(d.shouldNotifyUser("bash", input)).toBe(false);
    // After the key slides out of the window entirely, it can notify again.
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.windowSize + 1; i++) {
      d.recordResult(
        "read",
        { path: `/f${i}` },
        resultSignature(false, textResult(`content ${i}`))
      );
    }
    expect(d.shouldNotifyUser("bash", input)).toBe(true);
  });

  test("outcome-varying repetition is never blocked — it may be legitimate progress", () => {
    const d = new LoopDetector();
    const input = { pattern: "TODO" };
    for (let i = 0; i < 8; i++) {
      d.recordResult(
        "grep",
        input,
        resultSignature(false, textResult(`match ${i}`))
      );
    }
    expect(d.detectAfterResult("grep", input)).toBeNull();
  });

  test("old history sliding out of the window resets detection", () => {
    const d = new LoopDetector();
    const input = { command: "bun test" };
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.repeatedResultThreshold; i++) {
      d.recordResult("bash", input, resultSignature(true, textResult("fails")));
    }
    // Push enough unrelated work to evict the failing runs from the window.
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.windowSize + 1; i++) {
      d.recordResult(
        "read",
        { path: `/f${i}` },
        resultSignature(false, textResult(`content ${i}`))
      );
    }
    expect(d.detectAfterResult("bash", input)).toBeNull();
  });

  test("different arguments are a different call", () => {
    const d = new LoopDetector();
    for (let i = 0; i < DEFAULT_DETECTOR_CONFIG.repeatedResultThreshold; i++) {
      d.recordResult(
        "bash",
        { command: "bun test" },
        resultSignature(true, textResult("fails"))
      );
    }
    expect(
      d.detectAfterResult("bash", { command: "bun test --bail" })
    ).toBeNull();
  });
});
