import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import {
  readRequestText,
  respondJson,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import * as catalogCapture from "../../agents/prepared-model-runtime.capture.js";
import { resolvePreparedModelRuntimeOwnerBySnapshot } from "../../agents/prepared-model-runtime.owner.js";
import { registerPreparedModelRuntimePublicationListener } from "../../agents/prepared-model-runtime.publication-events.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  catalogAgents,
  catalogDiscoverySource,
  catalogReply,
  createCatalogAuthProfiles,
  createCatalogState,
  writeCatalogPlugin,
} from "./models-catalog-fixture.test-support.js";
import { serveModelsEndpoint, startModelsGateway } from "./models-integration.test-support.js";

const provider = "cold-start-fixture";
const model = "live-chat";
const modelRef = `${provider}/${model}`;
const agentId = "main";

it.for([
  { name: "W: sees a pending provider acquisition on the configured owner at capture" },
  { name: "R1: sends explicit low thinking on the first turn", thinking: "low", effort: "low" },
  { name: "R2: sends the catalog default thinking on the first turn", effort: "medium" },
  {
    name: "Control: uses published facts without another acquisition",
    warm: true,
    effort: "medium",
  },
])("$name (#215021)", { timeout: 45_000 }, async ({ thinking, effort, warm }, { signal }) => {
  await using state = await createCatalogState("cold-start-catalog-215021");
  const discoveryStarted = createDeferred();
  const releaseDiscovery = createDeferred();
  const catalogPublished = createDeferred();
  const requests: Array<{
    model: unknown;
    reasoning_effort?: unknown;
    prompt_cache_key?: unknown;
  }> = [];
  let discoveryRequests = 0;
  const endpoint = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      discoveryRequests++;
      discoveryStarted.resolve();
      void releaseDiscovery.promise.then(() => respondJson(response, { data: [{ id: model }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      void readRequestText(request)
        .then((body) => {
          const { model: requestedModel, reasoning_effort, prompt_cache_key } = JSON.parse(body);
          requests.push({ model: requestedModel, reasoning_effort, prompt_cache_key });
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(catalogReply("chatcmpl-215021", model, "Cold start reply"));
        })
        .catch((error: unknown) => respondJson(response, { error: String(error) }, 500));
      return;
    }
    respondJson(response, {}, 404);
  });
  await using listener = await serveModelsEndpoint(endpoint);
  const baseUrl = `${listener.baseUrl}/v1`;
  const pluginPath = await writeCatalogPlugin(
    state,
    provider,
    `module.exports = { id: ${JSON.stringify(provider)}, register(api) { api.registerProvider({
      id: ${JSON.stringify(provider)}, label: "Cold-start catalog fixture", auth: [],
      // With no live row, this provider exposes only off. A published row owns its ladder.
      resolveThinkingProfile: () => ({ levels: [{ id: "off" }], defaultLevel: "off" }),
      ${catalogDiscoverySource(provider, baseUrl, {
        wrappedRows: true,
        error: "Cold-start discovery failed",
        model: {
          name: "Live chat",
          reasoning: true,
          compat: {
            thinkingFormat: "openai",
            supportsReasoningEffort: true,
            supportedReasoningEfforts: ["low", "medium"],
            thinkingLevels: ["off", "low", "medium"],
            defaultThinkingLevel: "medium",
            supportsPromptCacheKey: true,
          },
        },
      })},
    }); } };`,
    {
      activation: { onStartup: true },
      modelCatalog: { discovery: { [provider]: "refreshable" } },
    },
  );
  const token = "cold-start-gateway-fixture-token";
  const cfg = {
    agents: catalogAgents(state, {
      skipBootstrap: true,
      model: { primary: modelRef, fallbacks: [] },
    }),
    // This supplies the cold transport fallback, with all model facts coming from discovery.
    models: {
      catalogRefresh: { enabled: false },
      providers: { [provider]: { baseUrl, api: "openai-completions", models: [] } },
    },
    plugins: { allow: [provider], load: { paths: [pluginPath] }, slots: { memory: "none" } },
    tools: { profile: "minimal" },
    discovery: { mdns: { mode: "off" } },
    update: { checkOnStart: false },
    gateway: { mode: "local", auth: { mode: "token", token } },
  } satisfies OpenClawConfig;
  await state.writeConfig(cfg);
  await state.writeAuthProfiles(
    createCatalogAuthProfiles({ [provider]: "cold-start-fixture-key" }),
  );
  await using gateway = await startModelsGateway(state, cfg, token);
  const unregister = registerPreparedModelRuntimePublicationListener((event) => {
    if (event.phase === "catalog-published" && event.modelFactsChanged) {
      catalogPublished.resolve();
    }
  });
  try {
    await withinTest(gateway.server.startupSettled, signal);
    await withinTest(discoveryStarted.promise, signal);
    expect(discoveryRequests).toBe(1);
    if (warm) {
      releaseDiscovery.resolve();
      await withinTest(catalogPublished.promise, signal);
    }
    const captured = createDeferred<{ pending: boolean; published: boolean }>();
    const captureCatalog = catalogCapture.capturePreparedModelRuntimeCatalog;
    const capture = vi.spyOn(catalogCapture, "capturePreparedModelRuntimeCatalog");
    capture.mockImplementation((snapshot, source) => {
      const owner = source && resolvePreparedModelRuntimeOwnerBySnapshot(source);
      if (source === snapshot && source.agentId === agentId && owner?.provenance === "configured") {
        // The snapshot's live status getter belongs to the same catalog access as this capture.
        captured.resolve({
          pending: source.modelCatalog.pendingProviders?.includes(provider) === true,
          published:
            source
              .readFullModelCatalog?.()
              ?.entries.some((row) => row.provider === provider && row.id === model) === true,
        });
      }
      return captureCatalog(snapshot, source);
    });
    try {
      const turn = gateway.client.request<{ status: string }>(
        "agent",
        {
          agentId,
          message: "Reply with the marker.",
          idempotencyKey: "cold-start-turn",
          thinking,
        },
        { expectFinal: true, signal },
      );
      const observed = await withinTest(
        awaitGateBeforeSettlement(captured.promise, turn, "Turn completed before catalog capture"),
        signal,
      );
      releaseDiscovery.resolve();
      expect(observed).toEqual({ pending: !warm, published: Boolean(warm) });
      await withinTest(catalogPublished.promise, signal);
      try {
        await expect(turn).resolves.toMatchObject({ status: "ok" });
      } finally {
        expect(discoveryRequests).toBe(1);
      }
      if (effort) {
        expect(requests).toEqual([
          { model, reasoning_effort: effort, prompt_cache_key: expect.stringMatching(/\S/) },
        ]);
      }
    } finally {
      capture.mockRestore();
    }
  } finally {
    releaseDiscovery.resolve();
    unregister();
  }
});
