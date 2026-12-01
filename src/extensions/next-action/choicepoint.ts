// Mechanical choice-point detection — zero LLM. The question we answer:
// does the agent's final message read as waiting for a user decision rather
// than being a completed report? Conservative on purpose: false positives
// cost a cheap LLM call, false negatives cost nothing (the user just types
// as usual).

// Proposal/confirmation phrasing in English and Vietnamese — the two
// languages this pack's users converse in. Matched case-insensitively
// against the tail of the message, where the ask lives.
const PROPOSAL_PATTERNS = [
  /\bshould i\b/i,
  /\bshall i\b/i,
  /\bdo you want\b/i,
  /\bwould you like\b/i,
  /\bwant me to\b/i,
  /\bwhich (option|approach|one)\b/i,
  /\bchoose\b/i,
  /\bpick one\b/i,
  /\byour call\b/i,
  /\bproceed\?/i,
  /\bgo ahead\?/i,
  /anh (chọn|muốn|thấy)/i,
  /có nên/i,
  /đồng ý/i,
  /anh quyết/i,
  /em làm tiếp/i,
  /tiếp tục không/i,
  /có muốn/i,
];

export function isChoicePoint(finalText: string): boolean {
  const trimmed = finalText.trim();
  if (trimmed.length < 20) {
    return false;
  }
  // Decision asks live at the end of the message; scanning the whole text
  // would false-positive on recapped questions deep inside a report.
  const tail = trimmed.slice(-600);

  if (PROPOSAL_PATTERNS.some((pattern) => pattern.test(tail))) {
    return true;
  }

  // A question mark in the final two lines is a strong signal on its own —
  // but only the tail, since reports often quote or recap questions.
  const finalLines = tail.split("\n").filter((line) => line.trim().length > 0);
  const lastLine = finalLines[finalLines.length - 1] ?? "";
  if (lastLine.includes("?")) {
    return true;
  }

  return false;
}
