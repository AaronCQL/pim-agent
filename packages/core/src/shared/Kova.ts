import type { HLJSApi, Language, Mode } from "highlight.js";

// Keep import-free at runtime: the web bundle and pi's own highlight.js (v10) both register it.
// Ported from agent-lang's `editors/kova/syntaxes/kova.tmLanguage.json`, whose word lists
// `gen.mjs` takes from Kova's lexer: a renamed keyword is copied from there.

const KEYWORDS =
  "unreachable taskgroup continue become return break match panic spawn yield else hold lock for try if in " +
  "implements interface iterator extends import struct const enum test let var fn " +
  "indirect export packed unsafe mut own pub as";

const TYPES = "isize usize bool f32 f64 i8 i16 i32 i64 u8 u16 u32 u64 Self";

// Generic arguments against the name (`f<T>(`); the formatter spaces a comparison's `<`.
const GENERICS = String.raw`<(?![\s=])(?:[^<>()]|<(?:[^<>()]|<[^<>()]*>)*>)*>`;

function grammar(hljs: HLJSApi): Language {
  const keywords = {
    keyword: KEYWORDS,
    type: TYPES,
    literal: "false null true",
    built_in: "debug_print",
  };
  const notKeyword = `(?!(?:${KEYWORDS.replaceAll(" ", "|")})\\b)`;

  // `${…}` is code up to its matching `}`; filled in below, as code holds strings.
  const interpolation: Mode = { begin: /\$\{/, end: /\}/, keywords };
  const braces: Mode = { begin: /\{/, end: /\}/, keywords };
  const code: Mode[] = [
    hljs.C_LINE_COMMENT_MODE,
    {
      className: "string",
      begin: /"{3,}/,
      end: /"{3,}/,
      contains: [hljs.BACKSLASH_ESCAPE, interpolation],
    },
    {
      className: "string",
      begin: /"/,
      end: /"|$/,
      contains: [hljs.BACKSLASH_ESCAPE, interpolation],
    },
    {
      className: "string",
      begin: /'/,
      end: /'|$/,
      contains: [hljs.BACKSLASH_ESCAPE],
    },
    { className: "meta", begin: /#[a-z_]\w*/ },
    // `type` is a word only where it declares one.
    {
      className: "keyword",
      begin: /(?<=^\s*|\b(?:pub|export) )type(?=\s+\w)/,
    },
    {
      className: "number",
      begin:
        /\b(?:0[xob][0-9A-Fa-f_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:h|min|s|ms|us|ns|[eE][+-]?\d[\d_]*)?)\b/,
    },
    { className: "literal", begin: /\b[A-Z][A-Z0-9_]+\b/ },
    {
      className: "title",
      begin: new RegExp(
        String.raw`\b${notKeyword}[a-z_]\w*(?=\s*\(|${GENERICS}\s*\()`
      ),
    },
    { className: "type", begin: /\b[A-Z]\w*\b/ },
  ];
  interpolation.contains = [braces, ...code];
  braces.contains = [braces, ...code];

  return { name: "Kova", keywords, contains: code };
}

export const Kova = { grammar };
