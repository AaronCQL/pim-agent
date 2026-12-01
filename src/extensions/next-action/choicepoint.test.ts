import { describe, expect, test } from "bun:test";
import { isChoicePoint } from "./choicepoint";

describe("isChoicePoint", () => {
  test("detects a trailing question", () => {
    expect(
      isChoicePoint(
        "I've prepared both implementations as described above.\n\nWhich one do you want me to merge?"
      )
    ).toBe(true);
  });

  test("detects English proposal phrasing", () => {
    expect(
      isChoicePoint(
        "The analysis is complete. Should I proceed with the merge now?"
      )
    ).toBe(true);
  });

  test("detects Vietnamese decision phrasing", () => {
    expect(
      isChoicePoint(
        "Em đã chuẩn bị xong hai phương án như trên, anh chọn hướng nào?"
      )
    ).toBe(true);
    expect(
      isChoicePoint(
        "Có nên bundle các built-in skills vào pim-agent không, anh quyết giúp em."
      )
    ).toBe(true);
  });

  test("rejects a plain completion report", () => {
    expect(
      isChoicePoint(
        "All tests pass. The PR is merged and main is up to date locally."
      )
    ).toBe(false);
  });

  test("rejects questions buried deep inside a long report", () => {
    const report =
      "Earlier you asked: should we bundle skills? After analysis the answer is no.\n\n" +
      "Padding line to push the question far from the tail of the message.\n".repeat(
        20
      ) +
      "Everything is merged and synced.";
    expect(isChoicePoint(report)).toBe(false);
  });

  test("rejects very short messages", () => {
    expect(isChoicePoint("OK?")).toBe(false);
  });
});
