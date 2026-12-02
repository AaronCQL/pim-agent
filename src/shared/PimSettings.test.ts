import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PimSettings } from "./PimSettings";

let previousExaApiKey: string | undefined;
let previousJinaApiKey: string | undefined;
let previousPimHomeDir: string | undefined;
let testPimHomeDir: string | undefined;

beforeAll(async () => {
  previousExaApiKey = process.env.EXA_API_KEY;
  previousJinaApiKey = process.env.JINA_API_KEY;
  previousPimHomeDir = process.env.PIM_HOME_DIR;
  testPimHomeDir = await mkdtemp(join(tmpdir(), "pim-settings-home-"));
  delete process.env.EXA_API_KEY;
  delete process.env.JINA_API_KEY;
  process.env.PIM_HOME_DIR = testPimHomeDir;
});

afterAll(async () => {
  if (previousExaApiKey === undefined) {
    delete process.env.EXA_API_KEY;
  } else {
    process.env.EXA_API_KEY = previousExaApiKey;
  }
  if (previousJinaApiKey === undefined) {
    delete process.env.JINA_API_KEY;
  } else {
    process.env.JINA_API_KEY = previousJinaApiKey;
  }
  if (previousPimHomeDir === undefined) {
    delete process.env.PIM_HOME_DIR;
  } else {
    process.env.PIM_HOME_DIR = previousPimHomeDir;
  }
  if (testPimHomeDir) {
    await rm(testPimHomeDir, { recursive: true, force: true });
  }
});

describe("PimSettings", () => {
  test("loads defaults from ~/.pim/settings.json", async () => {
    expect(PimSettings.path()).toBe(join(testPimHomeDir!, "settings.json"));
    await expect(PimSettings.get("tps")).resolves.toEqual({ enabled: false });
    await expect(PimSettings.get("powerline")).resolves.toEqual({
      enabled: true,
      showProviderPrefix: true,
    });
    await expect(PimSettings.get("exa")).resolves.toEqual({});
    await expect(PimSettings.get("jina")).resolves.toEqual({});
  });

  test("writes settings with private directory and file modes", async () => {
    await PimSettings.set("exa", { apiKey: "exa-test" });
    await PimSettings.set("jina", { apiKey: "jina-test" });

    const path = PimSettings.path();
    expect(path).toBe(join(testPimHomeDir!, "settings.json"));
    expect(await Bun.file(path).json()).toEqual({
      tps: { enabled: false },
      powerline: { enabled: true, showProviderPrefix: true },
      exa: { apiKey: "exa-test" },
      jina: { apiKey: "jina-test" },
      painter: {},
      nativeImageGen: { enabled: true },
      imagePreview: { maxWidthCells: 60, palette: true },
      viewMedia: { directToModel: {} },
      readSession: {},
      sessionTitle: {},
      agents: {},
      thinkingLevels: {},
    });

    expect((await stat(testPimHomeDir!)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("resolves API keys from env vars before settings", async () => {
    await PimSettings.set("exa", { apiKey: "exa-test" });
    await PimSettings.set("jina", { apiKey: "jina-test" });

    await expect(PimSettings.getExaApiKey()).resolves.toBe("exa-test");
    await expect(PimSettings.getJinaApiKey()).resolves.toBe("jina-test");

    process.env.EXA_API_KEY = "  exa-env  ";
    process.env.JINA_API_KEY = "";

    await expect(PimSettings.getExaApiKey()).resolves.toBe("exa-env");
    await expect(PimSettings.getJinaApiKey()).resolves.toBe("jina-test");
  });

  test("loads dedicated tool models", async () => {
    await PimSettings.set("viewMedia", {
      model: "vision-model",
      directToModel: {},
    });

    await expect(PimSettings.getViewMediaModel()).resolves.toBe("vision-model");
  });

  test("view_media default chain carries fallbacks behind the primary", async () => {
    // The chain machinery in runVisionFallback already falls through on
    // errors, but that only helps if the default list actually has more
    // than one entry — a single-model default means one 503 kills vision.
    // Clearing the configured model exercises the default rather than what
    // the previous test wrote into the shared settings file.
    await PimSettings.set("viewMedia", { model: "", directToModel: {} });
    const chain = (await PimSettings.getViewMediaModel()).split(",");
    expect(chain.length).toBeGreaterThan(1);
  });

  test("reads native image generation settings with defaults", async () => {
    await expect(PimSettings.getNativeImageGenEnabled()).resolves.toBe(true);
    await expect(PimSettings.getNativeImageGenModels()).resolves.toEqual([
      "gpt-6-luna",
    ]);

    await PimSettings.set("nativeImageGen", {
      enabled: false,
      models: " GPT-6-Luna, gpt-6-sol ,,",
    });

    await expect(PimSettings.getNativeImageGenEnabled()).resolves.toBe(false);
    await expect(PimSettings.getNativeImageGenModels()).resolves.toEqual([
      "gpt-6-luna",
      "gpt-6-sol",
    ]);
  });

  test("rejects invalid root setting values", async () => {
    await expect(
      PimSettings.set("exa", { apiKey: 123 } as never)
    ).rejects.toThrow('Invalid value for pim setting "exa"');
  });
});
