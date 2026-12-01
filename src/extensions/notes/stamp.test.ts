import { describe, expect, test } from "bun:test";
import { renderStamp } from "./index";

describe("renderStamp", () => {
  const now = new Date("2026-12-01T19:30:00");

  test("same-day note renders time only", () => {
    const line = "- [2026-12-01T19:21] chờ tester test rồi làm tiếp";
    expect(renderStamp(line, now)).toBe(
      "- [19:21] chờ tester test rồi làm tiếp"
    );
  });

  test("yesterday note gets a yday marker", () => {
    const line = "- [2026-11-30T19:21] chờ tester test";
    expect(renderStamp(line, now)).toBe("- [yday 19:21] chờ tester test");
  });

  test("older note renders the date", () => {
    const line = "- [2026-11-28T19:21] chờ tester test";
    expect(renderStamp(line, now)).toBe("- [28/11 19:21] chờ tester test");
  });

  test("legacy HH:MM stamps render unchanged", () => {
    const line = "- [19:21] old format note";
    expect(renderStamp(line, now)).toBe("- [19:21] old format note");
  });

  test("lines without stamps render unchanged", () => {
    const line = "- just some text";
    expect(renderStamp(line, now)).toBe("- just some text");
  });

  test("month boundary: yesterday across months", () => {
    const firstOfMonth = new Date("2026-12-01T08:00:00");
    const line = "- [2026-11-30T22:00] late night note";
    expect(renderStamp(line, firstOfMonth)).toBe(
      "- [yday 22:00] late night note"
    );
  });
});
