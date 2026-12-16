// The API key side: the catalogue it reads, the models magpie lists for the
// account (its own plan's coverage ∩ what the key serves ∩ what answers a chat
// request), the reasoning effort levels each declares, and the chat loader.
// Everything runs against the local fake.
import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { SenseNovaAIAuthPlugin, SenseNovaAuthPlugin, _internal, optionEnabled } from "./index.mjs"
import { fakeSenseNova, json } from "./fake.mjs"
import { MODELS_DEV_BASE_URL, normalizeModel, toConfigModel } from "./lib/models.mjs"

let f
let restoreFetch
afterEach(() => {
  restoreFetch?.()
  restoreFetch = undefined
  f?.close()
})

// the account one sign-in leaves behind: the console JWT for the pools, the
// API key (kept beside it) for the models and chat
const auth = { type: "oauth", access: "tok", refresh: "r", expires: Date.now() + 3600_000, accountId: "yiheng13", apiKey: "sk-test" }

// the catalogue the key is served: two models the plan covers and chat
// answers, one the plan doesn't cover (the vendor 403s it), one that draws
// (a chat endpoint 404s it)
const CATALOGUE = {
  data: [
    { id: "glm-5.2", name: "glm-5.2", context_length: 1048576, max_output_length: 131072, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["tools", "json_mode", "reasoning"] },
    { id: "sensenova-6.8-flash-lite", name: "sensenova-6.8-flash-lite", context_length: 262144, max_output_length: 65536, input_modalities: ["text", "image"], output_modalities: ["text"], supported_features: ["tools", "json_mode", "reasoning"] },
    { id: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash", context_length: 1048576, max_output_length: 65536, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["reasoning"] },
    { id: "sensenova-u1.5-lite", name: "sensenova-u1.5-lite", context_length: 262144, max_output_length: 65536, input_modalities: ["text"], output_modalities: ["image"], supported_features: ["tools"] },
  ],
}

// the plan this account's pools cover
const PLAN = (ids) => ({ plan: { name: "Free Plan" }, pools: [{ name: "通用积分池", pool_type: "default", model_ids: ids }] })

// routes for a listing: the pools the console shows and the catalogue the key
// is served. Both are counted so a test can say what was asked for.
function serve(list = CATALOGUE, planIds = ["glm-5.2", "sensenova-6.8-flash-lite", "sensenova-u1.5-lite"]) {
  f.route("GET /models", (r) => {
    expect(r.headers.get("authorization")).toBe("Bearer sk-test")
    return json(list)
  })
  f.route("GET /lite/console/v1/tokenplan/pool-usage", (r) => {
    expect(r.headers.get("authorization")).toBe("Bearer tok")
    return json(PLAN(planIds))
  })
}

const MODELS_DEV = {
  providers: {
    sensenova: {
      models: {
        "glm-5.2": { reasoning_options: [{ type: "effort", values: ["none", "high"] }] },
        "sensenova-6.8-flash-lite": {
          reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "max"] }],
        },
      },
    },
  },
}

function serveModelsDev(payload = MODELS_DEV) {
  const fetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url === `${MODELS_DEV_BASE_URL}/catalog.json`) return json(payload)
    return fetch(input, init)
  }
  restoreFetch = () => {
    globalThis.fetch = fetch
  }
}

async function plugin(logs = []) {
  return SenseNovaAuthPlugin({
    client: {
      auth: { set: async () => {} },
      app: { log: ({ body }) => logs.push(body) },
    },
  })
}

// the host's own default for a lead it isn't told (host.js RENEW_LEAD)
const HOST_DEFAULT_LEAD = 5 * 60 * 1000

test("a cold listing gives the plan's models, not the raw catalogue", async () => {
  // no usage() read first: this is a fresh host process, or the first listing
  // after a sign-in. What the plan covers is read here, from this account.
  f = fakeSenseNova()
  serve()
  const p = await plugin()
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  // deepseek-v4.1-flash is in the catalogue but not the plan (403 from the
  // vendor); sensenova-u1.5-lite is in the plan but draws (404 at chat)
  expect(Object.keys(models).sort()).toEqual(["glm-5.2", "sensenova-6.8-flash-lite"])
})

test("the listing carries each model's limits, input kinds and effort tiers", async () => {
  f = fakeSenseNova()
  serve()
  const p = await plugin()
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["glm-5.2"].limit).toEqual({ context: 1048576, output: 131072 })
  // with models.dev unreachable, the curated fallback still tells the tiers
  expect(Object.keys(models["glm-5.2"].variants)).toEqual(["none", "high"])
  expect(Object.keys(models["sensenova-6.8-flash-lite"].variants)).toEqual(["none", "low", "medium", "high", "max"])
  // what is claimed is checkable from the reply itself: whether it takes images
  expect(models["sensenova-6.8-flash-lite"].capabilities.input.image).toBe(true)
  expect(models["glm-5.2"].capabilities.input.image).toBe(false)
  expect(models["glm-5.2"].api.npm).toBe("@ai-sdk/openai-compatible")
  expect(models["glm-5.2"].also).toEqual(["@ai-sdk/anthropic"])
  expect(models["sensenova-6.8-flash-lite"].api.npm).toBe("@ai-sdk/openai-compatible")
  expect(models["sensenova-6.8-flash-lite"].also).toEqual(["@ai-sdk/openai", "@ai-sdk/anthropic"])
})

test("the listing takes thinking tiers from models.dev's SenseNova catalogue", async () => {
  f = fakeSenseNova()
  serve()
  serveModelsDev()
  const p = await plugin()
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["glm-5.2"].variants).toEqual({
    none: { reasoningEffort: "none" },
    high: { reasoningEffort: "high" },
  })
  expect(models["sensenova-6.8-flash-lite"].variants).toEqual({
    none: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  })
})

test("models.dev-unlisted models take their documented specs from the local override", async () => {
  f = fakeSenseNova()
  // The live rows for these new models omit limits or carry the generic 1M
  // default. The local override supplies the official docs' values, while a
  // model models.dev already lists keeps its live limits untouched.
  const list = {
    data: [
      { id: "sensenova-6.9-flash", name: "sensenova-6.9-flash", context_length: 1048576, max_output_length: 65536, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["tools", "reasoning"] },
      { id: "sensenova-6.8-flash", name: "sensenova-6.8-flash", input_modalities: ["text"], output_modalities: ["text"] },
      { id: "sensenova-u1.6-lite", name: "sensenova-u1.6-lite", output_modalities: ["image"] },
      { id: "sensenova-6.8-flash-lite", name: "sensenova-6.8-flash-lite", context_length: 262144, max_output_length: 65536, input_modalities: ["text", "image"], output_modalities: ["text"], supported_features: ["tools", "reasoning"] },
    ],
  }
  serve(list, ["sensenova-6.9-flash", "sensenova-6.8-flash", "sensenova-u1.6-lite", "sensenova-6.8-flash-lite"])
  const p = await SenseNovaAuthPlugin({ magpie: {}, client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["sensenova-6.9-flash"].limit).toEqual({ context: 1048576, output: 393216 })
  expect(models["sensenova-6.9-flash"].modalities.input).toEqual(["text", "image"])
  expect(Object.keys(models["sensenova-6.9-flash"].variants)).toEqual(["none", "low", "high", "max"])
  expect(models["sensenova-6.9-flash"].variants.minimal).toBeUndefined()
  expect(models["sensenova-6.9-flash"].variants.medium).toBeUndefined()
  expect(models["sensenova-6.9-flash"].variants.xhigh).toBeUndefined()
  expect(models["sensenova-6.8-flash"].limit).toEqual({ context: 1048576, output: 131072 })
  expect(Object.keys(models["sensenova-6.8-flash"].variants)).toEqual([
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  // U1.6 Lite is image-only; the docs publish no token context, so it gets 0
  // rather than a fabricated 1M.
  expect(models["sensenova-u1.6-lite"].limit).toEqual({ context: 0, output: 0 })
  expect(models["sensenova-u1.6-lite"].modalities.output).toEqual(["image"])
  // models.dev-covered models keep the live limits.
  expect(models["sensenova-6.8-flash-lite"].limit).toEqual({ context: 262144, output: 65536 })
})

test("6.9 Flash relays Responses on both sites while 6.8 Flash keeps Chat and Messages", async () => {
  f = fakeSenseNova()
  const list = {
    data: [
      { id: "sensenova-6.9-flash", name: "sensenova-6.9-flash", context_length: 1048576, max_output_length: 65536, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["tools", "reasoning"] },
      { id: "sensenova-6.8-flash", name: "sensenova-6.8-flash", context_length: 1048576, max_output_length: 131072, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["tools", "reasoning"] },
    ],
  }
  serve(list, ["sensenova-6.9-flash", "sensenova-6.8-flash"])
  const p = await SenseNovaAuthPlugin({ magpie: {}, client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["sensenova-6.9-flash"].api.npm).toBe("@ai-sdk/openai-compatible")
  expect(models["sensenova-6.9-flash"].also).toEqual(["@ai-sdk/openai", "@ai-sdk/anthropic"])
  // The current docs no longer list 6.8 Flash and never declare a 6.8 -> 6.9
  // routing, so it keeps the Chat + Messages protocols its last official
  // section declared.
  expect(models["sensenova-6.8-flash"].also).toEqual(["@ai-sdk/anthropic"])

  const responses = await (await SenseNovaAuthPlugin({}, { protocol: "responses" })).provider.models(
    { id: "sensenova-token-plan", models: {} },
    { auth },
  )
  expect(responses["sensenova-6.9-flash"].api.npm).toBe("@ai-sdk/openai")
  expect(responses["sensenova-6.9-flash"].also).toEqual(["@ai-sdk/openai-compatible", "@ai-sdk/anthropic"])
  expect(responses["sensenova-6.8-flash"].api.npm).toBe("@ai-sdk/openai-compatible")

  f.route("GET /v1/models", () => json(list))
  const ai = await SenseNovaAIAuthPlugin({}, { baseURL: `${f.origin}/v1` })
  const aiModels = await ai.provider.models({}, { auth: { type: "api", key: "sk-international" } })
  expect(aiModels["sensenova-6.9-flash"].also).toEqual(["@ai-sdk/openai", "@ai-sdk/anthropic"])
  expect(aiModels["sensenova-6.8-flash"].also).toEqual(["@ai-sdk/anthropic"])
})

test("local overrides keep documented tiers when models.dev lists empty efforts", async () => {
  f = fakeSenseNova()
  const list = {
    data: [
      { id: "sensenova-6.9-flash", name: "sensenova-6.9-flash", input_modalities: ["text"], output_modalities: ["text"] },
      { id: "sensenova-6.8-flash", name: "sensenova-6.8-flash", input_modalities: ["text"], output_modalities: ["text"] },
      { id: "glm-5.2", name: "glm-5.2", input_modalities: ["text"], output_modalities: ["text"], supported_features: ["reasoning"] },
    ],
  }
  serve(list, ["sensenova-6.9-flash", "sensenova-6.8-flash", "glm-5.2"])
  serveModelsDev({
    providers: {
      sensenova: {
        models: {
          "sensenova-6.9-flash": { reasoning_options: [] },
          "sensenova-6.8-flash": { reasoning_options: [{ type: "toggle" }] },
          "glm-5.2": { reasoning_options: [{ type: "toggle" }] },
        },
      },
    },
  })
  const p = await SenseNovaAuthPlugin({ magpie: {}, client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  // The local override is authoritative for these ids: an empty / toggle-only
  // models.dev row must not short-circuit it into no variants.
  expect(Object.keys(models["sensenova-6.9-flash"].variants)).toEqual(["none", "low", "high", "max"])
  expect(Object.keys(models["sensenova-6.8-flash"].variants)).toEqual([
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  // A models.dev-covered model with no effort values keeps its toggle-only result.
  expect(models["glm-5.2"].capabilities.reasoning).toBe(true)
  expect(models["glm-5.2"].variants).toBeUndefined()
})

test("6.8 Flash Lite keeps its documented max tier on both providers", async () => {
  const lite = CATALOGUE.data.filter(({ id }) => id === "sensenova-6.8-flash-lite")
  f = fakeSenseNova()
  serve({ data: lite }, ["sensenova-6.8-flash-lite"])
  // models.dev still omits max: the local documented tier survives upstream.
  serveModelsDev({
    providers: {
      sensenova: {
        models: {
          "sensenova-6.8-flash-lite": {
            reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high"] }],
          },
        },
      },
    },
  })
  const p = await plugin()
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["sensenova-6.8-flash-lite"].variants.max).toEqual({ reasoningEffort: "max" })

  f.route("GET /v1/models", () => json({ data: lite }))
  const ai = await SenseNovaAIAuthPlugin({}, { baseURL: `${f.origin}/v1` })
  const aiModels = await ai.provider.models({}, { auth: { type: "api", key: "sk-international" } })
  expect(aiModels["sensenova-6.8-flash-lite"].variants.max).toEqual({ reasoningEffort: "max" })
})

test("the international listing reports only 6.9 Flash's native tiers", async () => {
  f = fakeSenseNova()
  f.route("GET /v1/models", () =>
    json({
      data: [
        { id: "sensenova-6.9-flash", name: "sensenova-6.9-flash", context_length: 1048576, max_output_length: 65536, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["tools", "reasoning"] },
      ],
    }),
  )
  serveModelsDev({
    providers: {
      sensenova: {
        models: {
          "sensenova-6.9-flash": {
            reasoning_options: [{ type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] }],
          },
        },
      },
    },
  })
  const p = await SenseNovaAIAuthPlugin({}, { baseURL: `${f.origin}/v1` })
  const models = await p.provider.models({}, { auth: { type: "api", key: "sk-international" } })
  expect(models["sensenova-6.9-flash"].limit).toEqual({ context: 1048576, output: 393216 })
  expect(Object.keys(models["sensenova-6.9-flash"].variants)).toEqual(["none", "low", "high", "max"])
  expect(models["sensenova-6.9-flash"].variants.minimal).toBeUndefined()
  expect(models["sensenova-6.9-flash"].variants.medium).toBeUndefined()
  expect(models["sensenova-6.9-flash"].variants.xhigh).toBeUndefined()
})

test("a model models.dev lists with no effort tiers offers none", async () => {
  f = fakeSenseNova()
  serve()
  serveModelsDev({
    providers: {
      sensenova: {
        models: { "glm-5.2": { reasoning_options: [{ type: "toggle" }] } },
      },
    },
  })
  const p = await plugin()
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["glm-5.2"].capabilities.reasoning).toBe(true)
  expect(models["glm-5.2"].variants).toBeUndefined()
})

test("the Token Plan declares Chat and Responses before a listing", async () => {
  const p = await plugin()
  const cfg = {}
  await p.config(cfg)
  expect(cfg.provider["sensenova-token-plan"].models["glm-5.2"].also).toEqual(["@ai-sdk/anthropic"])
  expect(cfg.provider["sensenova-token-plan"].models["sensenova-6.8-flash-lite"].also).toEqual([
    "@ai-sdk/openai",
    "@ai-sdk/anthropic",
  ])
})

test("the Token Plan can be declared on the Responses API", async () => {
  f = fakeSenseNova()
  serve()
  const p = await SenseNovaAuthPlugin({}, { protocol: "responses" })
  const cfg = {}
  await p.config(cfg)
  const provider = cfg.provider["sensenova-token-plan"]
  expect(provider.npm).toBe("@ai-sdk/openai-compatible")
  expect(provider.models["deepseek-flash"].modalities.input).toEqual(["text", "image"])
  expect(provider.models["glm-5.2"].provider.npm).toBe("@ai-sdk/openai-compatible")
  expect(provider.models["glm-5.2"].also).toEqual(["@ai-sdk/anthropic"])
  expect(provider.models["sensenova-6.8-flash-lite"].provider.npm).toBe("@ai-sdk/openai")
  expect(provider.models["sensenova-6.8-flash-lite"].variants).toEqual({
    none: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  })
  expect(provider.models["sensenova-6.8-flash-lite"].also).toEqual([
    "@ai-sdk/openai-compatible",
    "@ai-sdk/anthropic",
  ])
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(models["sensenova-6.8-flash-lite"].api.npm).toBe("@ai-sdk/openai")
  expect(models["sensenova-6.8-flash-lite"].variants).toEqual(
    provider.models["sensenova-6.8-flash-lite"].variants,
  )
  expect(models["sensenova-6.8-flash-lite"].also).toEqual([
    "@ai-sdk/openai-compatible",
    "@ai-sdk/anthropic",
  ])
})

test("a model the catalogue says doesn't reason gets no effort tiers", () => {
  // the gate is the catalogue's own supported_features, not a hand-kept table:
  // a model that stops reasoning stops offering tiers, with nothing to update
  const flat = _internal.modelOf({ id: "x", name: "x", context: 1000, output: 100, reasoning: false })
  expect(flat.reasoning).toBe(false)
  expect(flat.variants).toBeUndefined()
  const deep = _internal.modelOf({ id: "y", name: "y", context: 1000, output: 100, reasoning: true })
  expect(Object.keys(deep.variants)).toEqual(["none", "low", "high"])
})

test("the offline fallback keeps SenseNova's documented tiers", () => {
  // the curated table stands in when models.dev cannot be read: kimi-k3 and
  // glm-5.2 take no "none", deepseek-flash goes to max
  const tiers = (id) => Object.keys(_internal.modelOf({ id, name: id, context: 1, output: 1, reasoning: true }).variants)
  expect(tiers("kimi-k3")).toEqual(["low", "high", "max"])
  expect(tiers("glm-5.3")).toEqual(["low", "high", "max"])
  expect(tiers("deepseek-flash")).toEqual(["none", "low", "high", "max"])
  expect(tiers("deepseek-v4-flash")).toEqual(["none", "high"])
  expect(tiers("sensenova-6.8-flash")).toEqual(["minimal", "low", "medium", "high", "xhigh", "max"])
  expect(tiers("sensenova-6.9-flash")).toEqual(["none", "low", "high", "max"])
  expect(normalizeModel({ id: "sensenova-6.8-flash" }).efforts).toEqual([
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  const flash69 = normalizeModel({ id: "sensenova-6.9-flash" })
  expect(flash69.efforts).toEqual(["none", "low", "high", "max"])
  expect(Object.keys(toConfigModel(flash69, { protocol: "chat" }).variants)).toEqual([
    "none",
    "low",
    "high",
    "max",
  ])
  expect(_internal.modelOf({ id: "kimi-k3", name: "k", context: 1, output: 1, reasoning: true }).variants.max).toEqual({ reasoningEffort: "max" })
  // a model the table doesn't list keeps the common three
  expect(tiers("glm-5.4")).toEqual(["none", "low", "high"])
})

test("two accounts on different plans list different models", async () => {
  // nothing about the plan is kept between calls: a module global would let
  // the first account's plan filter the second's list
  f = fakeSenseNova()
  const p = await plugin()
  const wide = { ...auth, access: "tok-wide", apiKey: "sk-wide" }
  const narrow = { ...auth, access: "tok-narrow", apiKey: "sk-narrow" }
  f.route("GET /models", (r) => {
    const want = r.headers.get("authorization") === "Bearer sk-wide" ? CATALOGUE : { data: CATALOGUE.data.slice(0, 1) }
    return json(want)
  })
  f.route("GET /lite/console/v1/tokenplan/pool-usage", (r) => {
    const ids = r.headers.get("authorization") === "Bearer tok-wide"
      ? ["glm-5.2", "sensenova-6.8-flash-lite"]
      : ["glm-5.2"]
    return json(PLAN(ids))
  })
  const a = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth: wide })
  const b = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth: narrow })
  expect(Object.keys(a).sort()).toEqual(["glm-5.2", "sensenova-6.8-flash-lite"])
  expect(Object.keys(b)).toEqual(["glm-5.2"])
})

test("a plan read that fails keeps the bootstrap list rather than the catalogue", async () => {
  // the vendor refusing the pools says nothing about what the key can call,
  // so the raw catalogue (which holds a model that 403s) must not be listed
  f = fakeSenseNova()
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json({ error: "no" }, 500))
  f.route("GET /models", () => json(CATALOGUE))
  const p = await plugin()
  const given = { "glm-5.2": {} }
  expect(await p.provider.models({ id: "sensenova-token-plan", models: given }, { auth })).toEqual(given)
})

test("a key the platform has refused lists nothing, not the bootstrap set", async () => {
  // a refused key calls nothing, whatever the plan covers: falling back to the
  // bootstrap list here would advertise five models that every request to them
  // would fail on
  f = fakeSenseNova()
  serve()
  f.route("GET /models", () => json({ error: "unauthorized" }, 401))
  const logs = []
  const p = await plugin(logs)
  const given = { "glm-5.2": {} }
  expect(await p.provider.models({ id: "sensenova-token-plan", models: given }, { auth })).toEqual({})
  expect(logs.some((l) => l.level === "warn" && l.message.includes("API key was refused") && l.message.includes("401"))).toBe(true)
})

test("a 200 that carries no pools is a failed read, so the bootstrap list stands", async () => {
  // an empty plan and a reply that isn't the console's shape must not be read
  // the same way: the first means the account can call nothing, the second
  // means we don't know, and only the second falls back
  f = fakeSenseNova()
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json({ plan: { name: "Free Plan" } }))
  f.route("GET /models", () => json(CATALOGUE))
  const logs = []
  const p = await plugin(logs)
  const given = { "glm-5.2": {} }
  expect(await p.provider.models({ id: "sensenova-token-plan", models: given }, { auth })).toEqual(given)
  // the pins survive, but the log still says the plan could not be read rather
  // than that the account has no models
  expect(logs.some((l) => l.level === "warn" && l.message.includes("plan read failed"))).toBe(true)
  expect(logs.some((l) => l.message.includes("covers no models"))).toBe(false)
})

test("an account with no API key advertises no models and serves no chat", async () => {
  // the five models in the provider's config belong to an account that has a
  // key; without one, listing them would offer models whose requests go out
  // with no auth at all
  f = fakeSenseNova()
  const p = await plugin()
  const noKey = { type: "oauth", access: "tok", refresh: "r", expires: Date.now() + 3600_000, accountId: "yiheng13" }
  expect(await p.provider.models({ id: "sensenova-token-plan", models: { "glm-5.2": {} } }, { auth: noKey })).toEqual({})
  expect(await p.auth.loader(async () => noKey)).toEqual({})
})

test("the loader serves the models with the key, at the platform's base URL", async () => {
  f = fakeSenseNova()
  const p = await plugin()
  const loader = await p.auth.loader(async () => auth)
  // magpie sends "Authorization: Bearer <apiKey>" for @ai-sdk/openai-compatible
  // itself (host.js sdkHeaders), so the loader only says where and with what
  expect(loader.apiKey).toBe("sk-test")
  expect(loader.baseURL).toBe(f.origin)
  // The loader supplies a plugin-local context guard (context-guard.mjs). It
  // sends first and re-labels only a generic 400; the low estimate is the
  // default.
  expect(typeof loader.fetch).toBe("function")
  f.route("POST /chat/completions", () =>
    json({ error: { message: "inference request is invalid", type: "invalid_request_error" } }, 400),
  )
  const res = await loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", messages: [{ role: "user", content: "x".repeat(2_400_000) }], max_tokens: 1000 }),
  })
  expect(res.status).toBe(400)
  const parsed = await res.json()
  expect(parsed.error.type).toBe("context_length_exceeded")
  expect(parsed.error.message).toContain("low estimate")
  // the vendor really was called: this classified a reply, it did not refuse
  // before sending
  expect(f.seen.filter((r) => r.path === "/chat/completions").length).toBe(1)
})

test("the loader resends a safety check 400 and returns the next answer", async () => {
  f = fakeSenseNova()
  let calls = 0
  f.route("POST /chat/completions", () => {
    calls++
    if (calls === 1) {
      return json(
        { error: { message: "safety check failed", type: "failed_precondition_error", code: "9", param: "9" } },
        400,
      )
    }
    return json({ choices: [{ message: { role: "assistant", content: "Hello" } }] })
  })
  const p = await plugin()
  const loader = await p.auth.loader(async () => auth)
  const res = await loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", messages: [{ role: "user", content: "Hi" }] }),
  })
  expect(calls).toBe(2)
  expect(res.status).toBe(200)
  expect((await res.json()).choices[0].message.content).toBe("Hello")
})

test("the loader asks a streamed chat for its final usage, so magpie can time its speed", async () => {
  f = fakeSenseNova()
  const p = await plugin()
  const loader = await p.auth.loader(async () => auth)
  f.route("POST /chat/completions", () => new Response("ok", { status: 200 }))
  const ask = (body) => loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "glm-5.2", messages: [{ role: "user", content: "hi" }], ...body }),
  })
  await ask({ stream: true })
  expect(f.seen.at(-1).json.stream_options).toEqual({ include_usage: true })
  await ask({})
  expect(f.seen.at(-1).json.stream_options).toBeUndefined()
})

test("the renewal lead is where the host reads it", async () => {
  // host.js takes the lead from auth (leadOf(a), a = auth), not from the
  // hooks object: on the wrong side of auth it is silently the host's default
  const p = await plugin()
  expect(p.refreshLead).toBeUndefined()
  expect(p.auth.refreshLead).toBe(_internal.EARLY_MS)
  expect(p.auth.refreshLead).toBeGreaterThan(HOST_DEFAULT_LEAD)
})

test("the sign-in asks for the account, its password and an optional key", async () => {
  const p = await plugin()
  const m = p.auth.methods[1] // the password method; [0] is the browser one
  expect(m.prompts.map((x) => x.key)).toEqual(["username", "password", "apiKey"])
  // the key is optional: an empty one passes, a non-sk- one doesn't
  expect(m.prompts[2].validate("")).toBeUndefined()
  expect(m.prompts[2].validate("sk-abc")).toBeUndefined()
  expect(m.prompts[2].validate("nope")).toContain("sk-")
  // the sign-in runs in the background: a url would open the console for nothing
  expect(m.authorize({ username: "u", password: "p", apiKey: "" }).url).toBe("")
})

test("a plan that names no models lists none, rather than the bootstrap set", async () => {
  // an empty plan is an answer, not a failed read: falling back to the
  // bootstrap list would offer models the vendor then refuses. The pools must
  // be read for this to mean anything — a test that returns {} before reading
  // them would pass whatever this branch does.
  f = fakeSenseNova()
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json({ plan: { name: "Free Plan" }, pools: [] }))
  f.route("GET /models", () => json(CATALOGUE))
  const logs = []
  const p = await plugin(logs)
  const given = { "glm-5.2": {} }
  const models = await p.provider.models({ id: "sensenova-token-plan", models: given }, { auth })
  expect(models).toEqual({})
  expect(logs.some((l) => l.level === "warn" && l.message.includes("plan covers no models"))).toBe(true)
  // it got as far as the plan, and stopped there: the catalogue was never asked
  expect(f.seen.some((r) => r.path.includes("pool-usage"))).toBe(true)
  expect(f.seen.some((r) => r.path === "/models")).toBe(false)
})

test("a plan and a catalogue that share no model list none", async () => {
  // both reads succeeded and agree there is nothing to offer: that is an
  // answer too, and the bootstrap set must not reappear to cover it up
  f = fakeSenseNova()
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(PLAN(["some-model-the-key-isnt-served"])))
  f.route("GET /models", () => json(CATALOGUE))
  const logs = []
  const p = await plugin(logs)
  const given = { "glm-5.2": {} }
  expect(await p.provider.models({ id: "sensenova-token-plan", models: given }, { auth })).toEqual({})
  expect(logs.some((l) => l.level === "warn" && l.message.includes("covers none of the live catalogue"))).toBe(true)
  // both were really consulted this time
  expect(f.seen.some((r) => r.path.includes("pool-usage"))).toBe(true)
  expect(f.seen.some((r) => r.path === "/models")).toBe(true)
})

test("an empty live catalogue keeps the declared models and says why", async () => {
  f = fakeSenseNova()
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(PLAN(["glm-5.2"])))
  f.route("GET /models", () => json({ data: [] }))
  const logs = []
  const p = await plugin(logs)
  const given = { "glm-5.2": {} }
  const models = await p.provider.models({ id: "sensenova-token-plan", models: given }, { auth })
  expect(Object.keys(models)).toEqual(["glm-5.2"])
  expect(logs.some((l) => l.level === "warn" && l.message.includes("live catalogue lists no usable models"))).toBe(true)
})

test("create_key defaults on outside magpie, where the host has no option", () => {
  // OpenCode has no magpie.option: optionOn() used to answer false for an
  // unset option, which silently turned key creation off there while the
  // comment and the option's default:true said on
  expect(optionEnabled(undefined, {}, "create_key", true)).toBe(true)
  expect(optionEnabled(undefined, { create_key: false }, "create_key", true)).toBe(false)
  expect(optionEnabled({ option: () => false }, { create_key: true }, "create_key", true)).toBe(false)
  expect(optionEnabled({ option: () => true }, {}, "create_key", true)).toBe(true)
  // pruning stays opt-in in both hosts
  expect(optionEnabled(undefined, {}, "prune_old_keys", false)).toBe(false)
})
test("a key-only account lists what its key serves, with no plan read (plugins#1158)", async () => {
  // a key-only sign-in keeps no console token, so the pools can't be read;
  // the key's own /models is the only live word on what it can call, and the
  // static fallback (a free plan's models, no glm-5.3) must not stand in for it
  f = fakeSenseNova()
  const listed = {
    data: [
      { id: "glm-5.3", name: "glm-5.3", context_length: 1048576, max_output_length: 131072, input_modalities: ["text"], output_modalities: ["text"], supported_features: ["tools", "reasoning"] },
      ...CATALOGUE.data,
    ],
  }
  let poolReads = 0
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => {
    poolReads++
    return json({ error: "no" }, 401)
  })
  f.route("GET /models", (r) => {
    expect(r.headers.get("authorization")).toBe("Bearer sk-test")
    return json(listed)
  })
  const p = await plugin()
  const keyOnly = { type: "api", key: "sk-test" }
  const models = await p.provider.models({ id: "sensenova-token-plan", models: { "glm-5.2": {} } }, { auth: keyOnly })
  expect(Object.keys(models)).toContain("glm-5.3")
  expect(models["glm-5.3"].limit).toEqual({ context: 1048576, output: 131072 })
  // the image-output model still draws, key-only or not
  expect(Object.keys(models)).not.toContain("sensenova-u1.5-lite")
  // the model every key 403s stays out too
  expect(Object.keys(models)).not.toContain("deepseek-v4.1-flash")
  expect(poolReads).toBe(0)
})

// plugins#2595 (cybergy0162): the row SenseNova's live catalogue gives for its
// U1.6 Lite, as the report quotes it, byte for byte. Its images API draws
// with it (a PNG); the record said text, so it was listed as a chat model.
const U16_ROW = JSON.parse(
  '{"id":"sensenova-u1.6-lite","input_modalities":["text","image"],"output_modalities":["image"],"businesses":["tokenplan","metered"]}',
)

test("an image model is listed in magpie as giving images, not text (plugins#2595)", async () => {
  f = fakeSenseNova()
  serve({ data: [...CATALOGUE.data, U16_ROW] }, ["glm-5.2", "sensenova-6.8-flash-lite", "sensenova-u1.6-lite"])
  const p = await SenseNovaAuthPlugin({ client: { auth: { set: async () => {} } }, magpie: {} })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  const u = models["sensenova-u1.6-lite"]
  expect(u).toBeDefined()
  expect(u.modalities).toEqual({ input: ["text", "image"], output: ["image"] })
  // what magpie's host reads first: the capabilities' word
  expect(u.capabilities.output).toEqual({ text: false, image: true })
  expect(u.capabilities.input).toMatchObject({ text: true, image: true })
  // the images API takes no tools
  expect(u.tool_call).toBe(false)
  expect(u.capabilities.toolcall).toBe(false)
  expect(u.reasoning).toBe(false)
  expect(u.variants).toBeUndefined()
})

test("modelOf gives what the row says it gives, text when it says nothing (plugins#2595)", () => {
  const draws = _internal.modelOf({
    id: U16_ROW.id,
    input_modalities: U16_ROW.input_modalities,
    output_modalities: U16_ROW.output_modalities,
  })
  expect(draws.modalities.output).toEqual(["image"])
  expect(draws.capabilities.output).toEqual({ text: false, image: true })
  expect(draws.tool_call).toBe(false)
  expect(draws.capabilities.toolcall).toBe(false)
  // nothing said, an empty list, or only kinds no record names: text, as before
  for (const output_modalities of [undefined, [], ["decisions"]]) {
    const m = _internal.modelOf({ id: "x", output_modalities })
    expect(m.modalities.output).toEqual(["text"])
    expect(m.capabilities.output).toEqual({ text: true })
    // the capability flag and the plain flag always say the same thing
    expect(m.capabilities.toolcall).toBe(m.tool_call)
  }
  // a model that gives both stays a chat model that also draws
  const both = _internal.modelOf({ id: "y", output_modalities: ["text", "image"], supported_features: ["tools"] })
  expect(both.modalities.output).toEqual(["text", "image"])
  expect(both.capabilities.output).toEqual({ text: true, image: true })
  expect(both.tool_call).toBe(true)
})

test("guard scope: only the ambiguous vendor is covered, and off disables it", async () => {
  const { guardCovers } = await import("./index.mjs")
  expect(guardCovers("sensenova-6.8-flash-lite", true)).toBe(true)
  expect(guardCovers("deepseek-flash", true)).toBe(false)
  expect(guardCovers("sensenova-6.8-flash-lite", false)).toBe(false)
  expect(guardCovers("vendor/sensenova-6.9-flash", true)).toBe(true)
  // outside magpie, the fallback decides: guard on
  const on = optionEnabled(undefined, {}, "context_guard", true)
  expect(on).toBe(true)
  // the host value overrides the plugin's fallback
  expect(optionEnabled({ option: () => false }, { context_guard: true }, "context_guard", true)).toBe(false)
})

test("guard off still keeps the reasoning repair wrapper (independent switches)", async () => {
  f = fakeSenseNova()
  const p = await SenseNovaAuthPlugin(
    { client: { auth: { set: async () => {} } }, magpie: { option: (_id, key) => (key === "context_guard" ? false : undefined) } },
    { context_guard: false },
  )
  const loader = await p.auth.loader(async () => auth)
  // The context guard is off but the #7668 repair has its own switch: the
  // fetch is still wrapped, and the reasoning alias is still dropped.
  expect(loader.fetch).not.toBe(globalThis.fetch)
  const assistant = { role: "assistant", content: "", reasoning: "look up", reasoning_content: "look up" }
  let seen
  f.route("POST /chat/completions", (req) => {
    seen = req.json
    return json({ choices: [] })
  })
  await loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", stream: true, messages: [assistant] }),
  })
  expect(seen.messages[0].reasoning).toBeUndefined()
  expect(seen.messages[0].reasoning_content).toEqual("look up")
})

test("loader keeps a standalone reasoning field on an assistant tool-call turn", async () => {
  f = fakeSenseNova()
  const p = await plugin()
  const loader = await p.auth.loader(async () => auth)
  let seen
  f.route("POST /chat/completions", (req) => {
    seen = req.json
    return json({ choices: [] })
  })
  const turn = {
    role: "assistant",
    content: "",
    reasoning: "plan A: call get_number",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "get_number", arguments: "{}" } }],
  }
  await loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", stream: true, messages: [turn] }),
  })
  expect(seen.messages[0]).toEqual(turn)
})

test("the guard judges against the live catalogue window, not the curated fallback", async () => {
  // The window comes from the live catalogue (10,000 here), not the curated
  // fallback (sensenova-6.8-flash-lite: 262,144, which would not classify).
  f = fakeSenseNova()
  const live = {
    data: [{ id: "sensenova-6.8-flash-lite", name: "sensenova-6.8-flash-lite", context_length: 10_000, max_output_length: 1000,
      input_modalities: ["text"], output_modalities: ["text"] }],
  }
  serve(live, ["sensenova-6.8-flash-lite"])
  const p = await plugin()
  await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  const loader = await p.auth.loader(async () => auth)
  f.route("POST /chat/completions", () =>
    json({ error: { message: "inference request is invalid", type: "invalid_request_error" } }, 400),
  )
  const res = await loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", messages: [{ role: "user", content: "x".repeat(1_000_000) }], max_tokens: 1000 }),
  })
  expect(res.status).toBe(400)
  expect((await res.json()).error.type).toBe("context_length_exceeded")
})

test("the guard uses a catalogue changed after the loader was created", async () => {
  f = fakeSenseNova()
  let window = 10_000
  serve({
    data: [{ id: "sensenova-6.8-flash-lite", name: "sensenova-6.8-flash-lite", context_length: 10_000, max_output_length: 1000,
      input_modalities: ["text"], output_modalities: ["text"] }],
  }, ["sensenova-6.8-flash-lite"])
  const p = await plugin()
  await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  const loader = await p.auth.loader(async () => auth)
  f.route("POST /chat/completions", () =>
    json({ error: { message: "inference request is invalid", type: "invalid_request_error" } }, 400),
  )
  const send = () => loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // 800k chars at the run cap of 8 = 100,000 low-estimate tokens. Over a
    // 10,000 window, under a 200,000 window.
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", messages: [{ role: "user", content: "x".repeat(800_000) }], max_tokens: 1000 }),
  })
  expect((await (await send()).json()).error.type).toBe("context_length_exceeded")
  // Refresh the catalogue AFTER the loader exists; a once-at-loader-time read
  // would still use 10,000 and keep classifying this request.
  window = 200_000
  f.route("GET /models", () => json({
    data: [{ id: "sensenova-6.8-flash-lite", name: "sensenova-6.8-flash-lite", context_length: window, max_output_length: 1000,
      input_modalities: ["text"], output_modalities: ["text"] }],
  }))
  // a new API key gives the catalog a fresh bucket, so the refreshed row is read
  const freshAuth = { ...auth, apiKey: "sk-refreshed" }
  await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth: freshAuth })
  const later = await loader.fetch(`${f.origin}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "sensenova-6.8-flash-lite", messages: [{ role: "user", content: "x".repeat(800_000) }], max_tokens: 1000 }),
  })
  expect((await later.json()).error.type).toBe("invalid_request_error")
})

