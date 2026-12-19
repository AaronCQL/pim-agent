import { expect, test } from "bun:test";
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
  type FauxResponseStep,
  type ToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";

import { Jobs, type JobsListener } from "../../jobs/Jobs";
import { JobSession } from "../../jobs/JobSession";
import { Sleep } from "../../jobs/Sleep";
import { usePimHome } from "../../shared/fixtures/home";
import subagent from "./index";
import { childLoaderOptions, childSession, childToolNames } from "./subagent";

const home = usePimHome("pim-notify-wake-");

function call(name: string, args: ToolCall["arguments"]) {
  return reply(fauxToolCall(name, args), { stopReason: "toolUse" });
}

async function scripted(
  extensionFactories: InlineExtension[],
  responses: FauxResponseStep[],
  tools?: string[]
) {
  const model = fauxProvider({ models: [{ id: "gpt-6.3-astra" }] });
  model.setResponses(responses);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(model.provider);
  const options = {
    cwd: home.path,
    agentDir: home.path,
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
  };
  const eventBus = createEventBus();
  const resourceLoader = new DefaultResourceLoader({
    ...options,
    eventBus,
    extensionFactories,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    ...options,
    resourceLoader,
    sessionManager: SessionManager.inMemory(home.path),
    modelRuntime,
    model: model.getModel(),
    tools,
  });
  return { session, eventBus };
}

test("a blocking child notify wakes sleeping Astra, consumes its steer and returns a result", async () => {
  const asking = Promise.withResolvers<void>();
  const finishing = Promise.withResolvers<void>();
  // Release each child response only once sleep is listening, not on tool_call.
  const naps = [asking, finishing];
  const jobs = new (class extends Jobs {
    public override subscribe(id: string, listener: JobsListener) {
      const off = super.subscribe(id, listener);
      if (id === session.sessionId) {
        naps.shift()?.resolve();
      }
      return off;
    }
  })();
  const question = "Which target?";
  const answer = "Linux";
  const result = "Linux checks passed";
  const sleep = () => call("sleep", { duration_ms: 60_000 });
  const seen: unknown[] = [];
  let waitingAtSteer = false;
  const childScript: FauxResponseStep[] = [
    async () => {
      await asking.promise;
      return call("notify", { message: question, waitForReply: true });
    },
    async ({ messages }) => {
      seen.push(messages.at(-1));
      await finishing.promise;
      return reply(result);
    },
  ];
  const { session } = await scripted(
    [
      JobSession.extension(jobs, []),
      (pi) => Sleep.register(pi, jobs),
      subagent({
        jobs,
        async createSession({ cwd }, spec) {
          const child = await scripted(
            childLoaderOptions(cwd, spec.jobs, spec.notify).extensionFactories,
            childScript,
            [...childToolNames(spec.activeToolNames ?? [], spec.notify)]
          );
          return childSession(child.session, child.eventBus, spec.jobs);
        },
      }),
    ],
    [
      call("subagent", { action: "spawn", prompt: "Run checks" }),
      sleep(),
      ({ messages }) => {
        waitingAtSteer =
          jobs.list(session.sessionId)[0]?.waitingForReply === true;
        seen.push(messages.at(-1));
        return call("subagent", { action: "steer", id: "S1", message: answer });
      },
      sleep(),
      ({ messages }) => {
        seen.push(messages.at(-1));
        return reply("Received");
      },
    ]
  );
  const timeout = setTimeout(() => void session.abort(), 10_000);
  try {
    await session.prompt("Delegate checks");
    expect(waitingAtSteer).toBe(true);
    expect(
      session.messages.filter(
        (m) => m.role === "toolResult" && m.toolName === "sleep"
      )
    ).toMatchObject([
      { details: { woken: true } },
      { details: { woken: true } },
    ]);
    expect(seen).toMatchObject([
      { role: "user", content: [{ text: expect.stringContaining(question) }] },
      {
        role: "toolResult",
        toolName: "notify",
        isError: false,
        content: [{ text: answer }],
      },
      { role: "user", content: [{ text: expect.stringContaining(result) }] },
    ]);
  } finally {
    clearTimeout(timeout);
    asking.resolve();
    finishing.resolve();
    await jobs.stopEverything();
    session.dispose();
  }
});
