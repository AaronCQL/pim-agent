import "../test/dom";

import { describe, expect, test } from "bun:test";

import { tokenized } from "../test/highlight";
import { Highlight, type Token } from "./highlight";

const text = (lines: readonly (readonly Token[])[]): readonly string[] =>
  lines.map((line) => line.map((token) => token.text).join(""));

describe("Highlight.tokenize", () => {
  // Go must not be requested by any other test.
  test("a language nobody has asked for yet comes back plain, then coloured", async () => {
    expect(Highlight.tokenize("const a = 1", "go")).toEqual([
      [{ text: "const a = 1" }],
    ]);

    const [line] = await tokenized("const a = 1", "go");

    expect(line?.find((token) => token.text === "const")?.role).toBe("keyword");
    expect(line?.find((token) => token.text === "1")?.role).toBe("number");
  });

  test("zig is coloured by pim's own grammar", async () => {
    const source =
      'const std = @import("std");\npub fn main() u8 {\n    return 42; // done\n}';
    const lines = await tokenized(source, "zig");
    const role = (text: string) =>
      lines.flat().find((token) => token.text === text)?.role;

    expect(text(lines)).toEqual(source.split("\n"));
    expect(role("const")).toBe("keyword");
    expect(role("@import")).toBe("type");
    expect(role('"std"')).toBe("string");
    expect(role("main")).toBe("function");
    expect(role("u8")).toBe("type");
    expect(role("42")).toBe("number");
    expect(role("// done")).toBe("comment");
  });

  test("kova is coloured by pim's own grammar", async () => {
    const source = [
      "#c(blocks)",
      "pub fn (p: mut Parser<C>)->feed(chunk: []u8) void!BadQuote {",
      "    let n = List<u8>.new() // done",
      '    out->append("took ${n.len()} in 10ms")',
      "    if type < limit { return MAX_SIZE }",
      "}",
      "type Check = fn() bool",
    ].join("\n");
    const lines = await tokenized(source, "kova");
    const role = (text: string) =>
      lines.flat().find((token) => token.text === text)?.role;

    expect(text(lines)).toEqual(source.split("\n"));
    expect(role("#c")).toBe("meta");
    expect(role("pub")).toBe("keyword");
    expect(role("mut")).toBe("keyword");
    expect(role("Parser")).toBe("type");
    expect(role("u8")).toBe("type");
    expect(role("feed")).toBe("function");
    expect(role("new")).toBe("function");
    expect(role("len")).toBe("function");
    expect(role("// done")).toBe("comment");
    expect(role('"took ${n.')).toBe("string");
    expect(role("MAX_SIZE")).toBe("number");
    // Only where it declares a type is `type` a keyword.
    expect(lines[4]?.find((token) => token.text.includes("type"))?.role).toBe(
      undefined
    );
    expect(lines[6]?.[0]).toEqual({ text: "type", role: "keyword" });
  });

  test("an unknown language is left alone rather than guessed at", () => {
    expect(Highlight.tokenize("not code at all", undefined)).toEqual([
      [{ text: "not code at all" }],
    ]);
    expect(Highlight.tokenize("x := 1", "unwritten")).toEqual([
      [{ text: "x := 1" }],
    ]);
  });

  test.each(["typescript", "javascript"])(
    "%s loads its JSX markup grammar without a separate XML request",
    async (lang) => {
      const source =
        'const view = (\n  <div class="panel">\n    <span>Hello</span>\n  </div>\n);';
      const lines = await tokenized(source, lang);
      const tokens = lines.flat();

      expect(text(lines)).toEqual(source.split("\n"));
      expect(tokens.find((token) => token.text === "div")?.role).toBe(
        "keyword"
      );
      expect(tokens.find((token) => token.text === "class")?.role).toBe(
        "variable"
      );
      expect(tokens.find((token) => token.text === '"panel"')?.role).toBe(
        "string"
      );
      expect(tokens.find((token) => token.text === "span")?.role).toBe(
        "keyword"
      );
    }
  );

  test("tokens are cut at newlines, and no character is lost", async () => {
    const source = 'const greeting = "hi";\n\nfunction f() {}';
    const lines = await tokenized(source, "typescript");

    expect(text(lines)).toEqual(source.split("\n"));
  });

  test("a construct spanning lines keeps its colour on every one of them", async () => {
    const lines = await tokenized(
      "/**\n * doc\n */\nconst a = 1;",
      "typescript"
    );

    expect(
      lines
        .slice(0, 3)
        .flat()
        .map((token) => token.role)
    ).toEqual(["comment", "comment", "comment"]);
  });

  test("markup in the source cannot escape into the tokens", async () => {
    const lines = await tokenized('const a = "<img src=x>";', "typescript");

    expect(text(lines).join("")).toContain('"<img src=x>"');
  });

  test("a diff colours its added and removed lines", async () => {
    const lines = await tokenized(
      "@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n unchanged",
      "diff"
    );

    expect(lines.map((line) => line[0]?.role)).toEqual([
      "meta",
      "removed",
      "added",
      undefined,
    ]);
  });
});

describe("the size cap", () => {
  const roles = (lines: readonly (readonly Token[])[]) =>
    lines.flat().map((token) => token.role);

  test("a block past a hundred kilobytes comes back plain", async () => {
    await tokenized("const a = 1;", "typescript");
    const wide = `const a = "${"x".repeat(2000)}";\n`.repeat(100);

    const lines = Highlight.tokenize(wide, "typescript");

    expect(wide.length).toBeGreaterThan(200_000);
    expect(roles(lines).every((role) => role === undefined)).toBe(true);
    expect(text(lines)[0]).toBe(wide.split("\n")[0]);
  });

  test("a block past two thousand lines comes back plain", async () => {
    await tokenized("const a = 1;", "typescript");
    const tall = "const a = 1;\n".repeat(2001);

    const lines = Highlight.tokenize(tall, "typescript");

    expect(tall.length).toBeLessThan(100_000);
    expect(roles(lines).every((role) => role === undefined)).toBe(true);
  });
});
