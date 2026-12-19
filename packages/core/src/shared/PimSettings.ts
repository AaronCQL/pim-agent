import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

import { Fs } from "./Fs";
import { FsErrors } from "./FsErrors";
import { Paths } from "./Paths";

const Percent = Type.Union([
  Type.Literal(false),
  Type.Integer({ minimum: 1, maximum: 99 }),
]);

const Schema = Type.Object({
  autoHandoff: Type.Object(
    {
      default: Type.Optional(Percent),
      models: Type.Optional(Type.Record(Type.String(), Percent)),
    },
    { default: {} }
  ),
  extensions: Type.Object(
    {
      toggles: Type.Record(Type.String(), Type.Boolean(), { default: {} }),
    },
    { default: { toggles: {} } }
  ),
  exa: Type.Object(
    {
      apiKey: Type.Optional(Type.String()),
    },
    { default: {} }
  ),
  jina: Type.Object(
    {
      apiKey: Type.Optional(Type.String()),
    },
    { default: {} }
  ),
  firecrawl: Type.Object(
    {
      apiKey: Type.Optional(Type.String()),
    },
    { default: {} }
  ),
  read: Type.Object(
    {
      dedupImages: Type.Boolean({ default: true }),
    },
    { default: { dedupImages: true } }
  ),
});

type Settings = Static<typeof Schema>;

const writes = Fs.serialised();

function path(): string {
  return join(Paths.pimHomeDir(), "settings.json");
}

function getExaApiKey(): Promise<string | undefined> {
  return apiKey("EXA_API_KEY", "exa");
}

function getJinaApiKey(): Promise<string | undefined> {
  return apiKey("JINA_API_KEY", "jina");
}

function getFirecrawlApiKey(): Promise<string | undefined> {
  return apiKey("FIRECRAWL_API_KEY", "firecrawl");
}

/** The env var wins over the settings file. */
async function apiKey(
  envName: string,
  key: "exa" | "jina" | "firecrawl"
): Promise<string | undefined> {
  return normalize(process.env[envName]) ?? normalize((await get(key)).apiKey);
}

function normalize(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

async function get<K extends keyof Settings>(key: K): Promise<Settings[K]> {
  const raw = await Fs.readJsonOr<unknown>(path(), {});
  const filled = Value.Default(Schema, raw);
  return (Value.Check(Schema, filled) ? filled : Value.Create(Schema))[key];
}

function set<K extends keyof Settings>(
  key: K,
  value: Settings[K]
): Promise<void> {
  return update(key, () => value);
}

async function acquire(lock: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      await mkdir(lock);
      return;
    } catch (error) {
      if (FsErrors.code(error) !== "EEXIST") {
        throw error;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Settings busy. If no process is writing, remove ${lock}`
        );
      }
      await Bun.sleep(20);
    }
  }
}

function update<K extends keyof Settings>(
  key: K,
  mutate: (current: Settings[K]) => Settings[K]
): Promise<void> {
  return writes.run(async () => {
    const settingsPath = path();
    await Paths.ensurePimHome();
    const lock = `${settingsPath}.lock`;
    await acquire(lock);
    try {
      const raw = await Fs.readJsonOrEmpty<unknown>(settingsPath, {});
      const current = Value.Default(Schema, raw);
      if (!Value.Check(Schema, current)) {
        throw new Error(`Invalid settings in ${settingsPath}`);
      }
      const next: Settings = { ...current, [key]: mutate(current[key]) };
      if (!Value.Check(Schema, next)) {
        throw new Error(`Invalid value for pim setting "${String(key)}"`);
      }
      await Fs.writeJson(settingsPath, next);
    } finally {
      await rmdir(lock);
    }
  });
}

export const PimSettings = {
  path,
  getExaApiKey,
  getJinaApiKey,
  getFirecrawlApiKey,
  get,
  set,
  update,
};
