/**
 * A parent agent's message as its running subagent reads it. A bare one looks like a user's, so the
 * child answers in text the parent never sees; a rule in `notify`'s description alone rarely helped.
 */
const HEADER =
  "[from your parent agent, which can't see your text while you work. Answer questions with notify]\n";

function of(message: string): string {
  return HEADER + message;
}

/** The message as the parent wrote it; any other text is unchanged. */
function strip(text: string): string {
  return text.startsWith(HEADER) ? text.slice(HEADER.length) : text;
}

export const ParentMessage = { of, strip };
