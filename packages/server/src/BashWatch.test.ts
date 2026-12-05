import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { until } from "#core/shared/fixtures/wait";
import { SpillCache } from "#core/shared/SpillCache";
import { type BashOutput, BashWatch } from "./BashWatch";

let home: string;
let previousHome: string | undefined;
let watch: BashWatch | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pim-bash-watch-"));
  previousHome = process.env.PIM_HOME_DIR;
  process.env.PIM_HOME_DIR = home;
  await Bun.write(join(SpillCache.dir(), ".keep"), "");
});

afterEach(async () => {
  watch?.stop();
  watch = undefined;
  if (previousHome === undefined) {
    delete process.env.PIM_HOME_DIR;
  } else {
    process.env.PIM_HOME_DIR = previousHome;
  }
  await rm(home, { recursive: true, force: true });
});

async function log(name: string, text: string): Promise<string> {
  const path = join(SpillCache.dir(), name);
  await writeFile(path, text);
  return path;
}

async function follow(
  stdoutPath: string | null,
  stderrPath: string | null
): Promise<BashOutput[]> {
  const sent: BashOutput[] = [];
  watch = await BashWatch.start(
    { stdoutPath, stderrPath },
    (output) => sent.push(output),
    () => true
  );
  return sent;
}

test("sends each log whole first, then only what is appended", async () => {
  const out = await log("bash-a.out", "one\n");
  const err = await log("bash-a.err", "");
  const sent = await follow(out, err);
  expect(sent).toEqual([
    { stream: "stdout", text: "one\n", from: 0 },
    { stream: "stderr", text: "", from: 0 },
  ]);
  await appendFile(out, "two\n");
  await appendFile(err, "warn\n");
  await until(() => sent.length === 4, "the appended output");
  expect(sent.slice(2)).toEqual([
    { stream: "stdout", text: "two\n" },
    { stream: "stderr", text: "warn\n" },
  ]);
});

test("a character split across polls arrives whole", async () => {
  const out = await log("bash-b.out", "");
  const sent = await follow(out, null);
  const euro = Buffer.from("€\n");
  await appendFile(out, euro.subarray(0, 1));
  await until(async () => (await Bun.file(out).size) === 1, "half written");
  await appendFile(out, euro.subarray(1));
  await until(
    () => sent.map((output) => output.text).join("") === "€\n",
    "the whole character"
  );
});

test("a long log starts near its end, at a line start", async () => {
  const lines = Array.from({ length: 40_000 }, (_, i) => `line ${i}\n`);
  const out = await log("bash-c.out", lines.join(""));
  const [first] = await follow(out, null);
  expect(first?.from).toBeGreaterThan(0);
  expect(first?.text.startsWith("line ")).toBe(true);
  expect(first?.text.endsWith("line 39999\n")).toBe(true);
  expect(Buffer.byteLength(first!.text)).toBeLessThanOrEqual(256 * 1024);
});

test.each([
  ["swept", (dir: string) => join(dir, "bash-gone.out")],
  ["outside the spill cache", () => join(tmpdir(), "bash-elsewhere.out")],
])("refuses logs that are %s", async (_name, pathIn) => {
  const path = pathIn(SpillCache.dir());
  if (!path.startsWith(SpillCache.dir())) {
    await writeFile(path, "secret");
  }
  try {
    await expect(follow(path, null)).rejects.toThrow("the job's logs are gone");
  } finally {
    await rm(path, { force: true });
  }
});

test("reads nothing while the client is not ready", async () => {
  const out = await log("bash-d.out", "held\n");
  let ready = false;
  const sent: BashOutput[] = [];
  watch = await BashWatch.start(
    { stdoutPath: out, stderrPath: null },
    (output) => sent.push(output),
    () => ready
  );
  expect(sent).toEqual([]);
  ready = true;
  await until(() => sent.length === 1, "the held output");
  expect(sent[0]?.text).toBe("held\n");
});
