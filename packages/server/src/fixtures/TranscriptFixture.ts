import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const ASSISTANT = {
  api: "openai-completions",
  provider: "test",
  model: "echo",
  stopReason: "stop",
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};

async function write(
  path: string,
  sessionId: string,
  cwd: string,
  turns: number
): Promise<void> {
  const timestamp = "2026-09-07T10:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: sessionId, cwd, timestamp },
    ...Array.from({ length: 2 * turns }, (_, index) => ({
      type: "message",
      id: String(index),
      parentId: index === 0 ? null : String(index - 1),
      timestamp,
      message: {
        role: index % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `message ${index}` }],
        timestamp: Date.parse(timestamp),
        ...(index % 2 === 0 ? {} : ASSISTANT),
      },
    })),
  ];
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}

export const TranscriptFixture = { write };
