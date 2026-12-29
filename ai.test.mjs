import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { SenseNovaAIAuthPlugin, SenseNovaAuthPlugin } from "./opencode.mjs"
import { fakeSenseNova, json, jwtOf } from "./fake.mjs"
import { AI_CONSOLE_ORIGIN } from "./lib/ai.mjs"
import { seal, unseal } from "./lib/dpapi.mjs"
import { MODELS_DEV_BASE_URL } from "./lib/models.mjs"

let server
let restoreFetch
afterEach(() => {
  restoreFetch?.()
  restoreFetch = undefined
  server?.close()
})

function serveModelsDev(payload) {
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

test("OpenCode exposes separate international and mainland providers", async () => {
  const international = await SenseNovaAIAuthPlugin()
  const mainland = await SenseNovaAuthPlugin()
  const cfg = {}
  await international.config(cfg)
  await mainland.config(cfg)
  expect(cfg.provider["sensenova-ai"]).toEqual({
    name: "SenseNova AI",
    api: "https://token.sensenova.ai/v1",
    npm: "@ai-sdk/openai-compatible",
    decide: true,
    models: {},
  })
  expect(cfg.provider["sensenova-token-plan"].api).toBe("https://token.sensenova.cn/v1")
  expect(international.provider.id).toBe(international.auth.provider)
  expect(international.auth.methods.map((method) => method.type)).toEqual(["api", "api"])
  expect(international.auth.methods.map((method) => method.label)).toContain("Refresh token")
  expect(international.auth.methods.map((method) => method.label)).toContain("API key")
  expect(international.auth.methods[0].label).toContain("Refresh token")
  expect(international.auth.methods[0].prompts[0].message).toContain("iam.ms-sc-01.maoshanwangtechapi.com")
  expect(typeof international.auth.usage).toBe("function")
  expect(international.auth.refresh).toBeUndefined()
})

test("the international provider can speak the Responses API", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () =>
    json({ data: [
      {
        id: "sensenova-6.8-flash-lite",
        context_length: 1048576,
        max_output_length: 131072,
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        supported_features: ["tools", "reasoning"],
      },
    ] }),
  )
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    protocol: "responses",
  })
  const cfg = {}
  await plugin.config(cfg)
  expect(cfg.provider["sensenova-ai"].npm).toBe("@ai-sdk/openai-compatible")
  const models = await plugin.provider.models({}, { auth: { type: "api", key: "sk-responses" } })
  expect(models["sensenova-6.8-flash-lite"].api.npm).toBe("@ai-sdk/openai")
  expect(Object.keys(models["sensenova-6.8-flash-lite"].variants)).toEqual(["none", "low", "medium", "high", "max"])
  expect(models["sensenova-6.8-flash-lite"].variants.high).toEqual({ reasoningEffort: "high" })
  expect(models["sensenova-6.8-flash-lite"].also).toEqual(["@ai-sdk/openai-compatible", "@ai-sdk/anthropic"])
})

test("the international listing takes thinking tiers from models.dev", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () =>
    json({ data: [
      {
        id: "sensenova-6.8-flash-lite",
        context_length: 1048576,
        max_output_length: 131072,
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        supported_features: ["tools", "reasoning"],
      },
    ] }),
  )
  serveModelsDev({
    providers: {
      sensenova: {
        models: {
          "sensenova-6.8-flash-lite": {
            reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "max"] }],
          },
        },
      },
    },
  })
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${server.origin}/v1` })
  const models = await plugin.provider.models({}, { auth: { type: "api", key: "sk-international" } })
  expect(models["sensenova-6.8-flash-lite"].variants).toEqual({
    none: { reasoningEffort: "none" },
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  })
})

test("an international API key can sign in, list models and call chat completions", async () => {
  server = fakeSenseNova()
  const baseURL = `${server.origin}/v1`
  server.route("GET /v1/models", (request) => {
    expect(request.headers.get("authorization")).toBe("Bearer sk-international")
    return json({ data: [
      { id: "sensenova-6.8-flash", context_length: 1048576, max_output_length: 131072, input_modalities: ["text", "image"], output_modalities: ["text"], businesses: ["tokenplan", "metered"] },
      { id: "sensenova-u1.6-lite", output_modalities: ["image"] },
    ] })
  })
  server.route("POST /v1/chat/completions", (request) => {
    expect(request.headers.get("authorization")).toBe("Bearer sk-international")
    expect(request.json.model).toBe("sensenova-6.8-flash")
    return json({ choices: [{ message: { role: "assistant", content: "Hello" } }] })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${baseURL}/` })
  const result = await plugin.auth.methods.find((method) => method.label === "API key").authorize({ apiKey: " Bearer sk-international " })
  expect(result.type).toBe("success")
  const auth = { type: "api", key: result.key }
  const loader = await plugin.auth.loader(() => auth)
  expect(loader.baseURL).toBe(baseURL)
  expect(loader.apiKey).toBe("sk-international")
  expect(typeof loader.fetch).toBe("function")
  const models = await plugin.provider.models({}, { auth })
  expect(Object.keys(models)).toEqual(["sensenova-6.8-flash"])
  expect(models["sensenova-6.8-flash"].limit).toEqual({ context: 1048576, output: 131072 })
  expect(Object.keys(models["sensenova-6.8-flash"].variants)).toEqual([
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  expect(models["sensenova-6.8-flash"].variants.none).toBeUndefined()
  expect(models["sensenova-6.8-flash"].capabilities.input.image).toBe(true)
  expect(models["sensenova-6.8-flash"].api.npm).toBe("@ai-sdk/openai-compatible")
  expect(models["sensenova-6.8-flash"].also).toEqual(["@ai-sdk/anthropic"])
  const reply = await loader.fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${loader.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: models["sensenova-6.8-flash"].id, stream: true, messages: [{ role: "user", content: "Hi" }] }),
  })
  expect((await reply.json()).choices[0].message.content).toBe("Hello")
  expect(server.seen.at(-1).json.stream_options).toEqual({ include_usage: true })
  expect(server.seen.map((request) => request.path)).toEqual(["/v1/models", "/v1/models", "/v1/chat/completions"])
})

test("direct API key sign-in requires an authentic catalogue response", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", (request) => request.headers.get("authorization") === "Bearer sk-html"
    ? new Response("<html>Proxy sign-in</html>", { headers: { "content-type": "text/html" } })
    : json({}, 503))
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${server.origin}/v1` })
  const method = plugin.auth.methods.find((entry) => entry.label === "API key")
  expect(await method.authorize({ apiKey: "not-an-api-key" })).toMatchObject({ type: "failed" })
  expect(server.seen).toHaveLength(0)
  expect(await method.authorize({ apiKey: "sk-html" })).toMatchObject({ type: "failed" })
  expect(await method.authorize({ apiKey: "sk-unverified" })).toMatchObject({ type: "failed" })
  expect(server.seen).toHaveLength(2)
})

test("balance lookup does not send inference credentials to console endpoints", async () => {
  server = fakeSenseNova()
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${server.origin}/v1` })
  const result = await plugin.auth.usage(() => ({ type: "api", key: "sk-inference-only" }))
  expect(result.error).toContain(`${AI_CONSOLE_ORIGIN}/console`)
  expect(result.signIn).toBe("kept")
  expect(result.balance).toBeUndefined()
  expect(server.seen).toHaveLength(0)
})

test("a refresh token with no magpie key creates one and keeps both tokens", async () => {
  server = fakeSenseNova()
  const access = [
    Buffer.from(JSON.stringify({ ext: { username: "nova-user", user_id: "uid-4" }, sub: "uid-4" })).toString("base64url"),
    "sig",
  ].join(".")
  server.route("POST /oauth2/token", (request) => {
    expect(request.form).toMatchObject({
      grant_type: "refresh_token",
      client_id: "nova",
      refresh_token: "r-old",
    })
    return json({ access_token: access, refresh_token: "r-new", expires_in: 10800 })
  })
  server.route("GET /iam/idp/v1/apiKeys", (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${access}`)
    return json({ api_keys: [], total_size: 0 })
  })
  server.route("POST /iam/idp/v1/apiKeys", (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${access}`)
    expect(request.json).toEqual({ displayname: "magpie" })
    return json({ api_key_plain: "sk-refresh-console" })
  })
  server.route("GET /iam/idp/v1/users/uid-4:novaCurrentUser", (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${access}`)
    expect(request.headers.get("x-user-id")).toBe("uid-4")
    return json({ username: "nova-user", email: "nova@example.com" })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: JSON.stringify({ refresh_token: "r-old" }) })
  expect(result.type).toBe("success")
  expect(await unseal(result.key)).toBe("sk-refresh-console")
  expect(await unseal(result.metadata.accessToken)).toBe(access)
  expect(await unseal(result.metadata.refreshToken)).toBe("r-new")
  expect(result.metadata.email).toBe("nova@example.com")
  expect(result.metadata.username).toBe("nova-user")
})

test("a refresh token sign-in keeps a claim email when the profile read fails", async () => {
  server = fakeSenseNova()
  const access = jwtOf({
    ext: { username: "nova-user", user_id: "uid-6", email: "claim@example.com" },
    sub: "uid-6",
  })
  server.route("POST /oauth2/token", () => json({ access_token: access, refresh_token: "r-new" }))
  server.route("GET /iam/idp/v1/apiKeys", () => json({ api_keys: [], total_size: 0 }))
  server.route("POST /iam/idp/v1/apiKeys", () => json({ api_key_plain: "sk-refresh-console" }))
  server.route("GET /iam/idp/v1/users/uid-6:novaCurrentUser", () => json({ message: "unavailable" }, 503))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: "r-old" })
  expect(result.type).toBe("success")
  expect(result.metadata.email).toBe("claim@example.com")
  expect(result.metadata.username).toBe("nova-user")
})

test("a refresh token reuses the existing magpie key", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-6" })
  server.route("POST /oauth2/token", () =>
    json({ access_token: access, refresh_token: "r-new", expires_in: 10800 }),
  )
  server.route("GET /iam/idp/v1/apiKeys", (request) => {
    expect(request.query.get("page_size")).toBe("50")
    if (request.query.get("page_token") === "page-2") {
      return json({
        api_keys: [{ id: "2", displayname: "magpie", api_key: "sk-existing", create_time: "2026-11-30T00:00:00Z" }],
        total_size: 2,
      })
    }
    return json({
      api_keys: [
        { id: "1", displayname: "magpie-1a2b3c4d-99999999-20261101-abcd", api_key: "sk-old", create_time: "2026-11-01T00:00:00Z" },
      ],
      total_size: 2,
      next_page_token: "page-2",
    })
  })
  server.route("GET /v1/models", (request) => {
    expect(request.headers.get("authorization")).toBe("Bearer sk-existing")
    return json({ data: [] })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: "r-old" })
  expect(result.type).toBe("success")
  expect(await unseal(result.key)).toBe("sk-existing")
  expect(server.seen.filter((request) => request.method === "POST" && request.path === "/iam/idp/v1/apiKeys")).toEqual([])
  expect(server.seen.filter((request) => request.path === "/v1/models")).toHaveLength(1)
})

test("a revoked magpie key is skipped and replaced", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-8" })
  server.route("POST /oauth2/token", () =>
    json({ access_token: access, refresh_token: "r-new", expires_in: 10800 }),
  )
  server.route("GET /iam/idp/v1/apiKeys", () =>
    json({ api_keys: [{ id: "1", displayname: "magpie", api_key: "sk-revoked" }], total_size: 1 }),
  )
  server.route("GET /v1/models", (request) => {
    expect(request.headers.get("authorization")).toBe("Bearer sk-revoked")
    return json({ message: "API key refused" }, 401)
  })
  server.route("POST /iam/idp/v1/apiKeys", (request) => {
    expect(request.json).toEqual({ displayname: "magpie" })
    return json({ api_key_plain: "sk-replacement" })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: "r-old" })
  expect(result.type).toBe("success")
  expect(await unseal(result.key)).toBe("sk-replacement")
  expect(server.seen.filter((request) => request.method === "POST" && request.path === "/iam/idp/v1/apiKeys")).toHaveLength(1)
})

test("an unverifiable magpie key is replaced instead of reused", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-9" })
  server.route("POST /oauth2/token", () =>
    json({ access_token: access, refresh_token: "r-new", expires_in: 10800 }),
  )
  server.route("GET /iam/idp/v1/apiKeys", () =>
    json({ api_keys: [{ id: "1", displayname: "magpie", api_key: "sk-unverified" }], total_size: 1 }),
  )
  server.route("GET /v1/models", () => json({ message: "unavailable" }, 503))
  server.route("POST /iam/idp/v1/apiKeys", () => json({ api_key_plain: "sk-replacement" }))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: "r-old" })
  expect(result.type).toBe("success")
  expect(await unseal(result.key)).toBe("sk-replacement")
})

test("a failed key listing does not create a duplicate magpie key", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-7" })
  server.route("POST /oauth2/token", () =>
    json({ access_token: access, refresh_token: "r-new", expires_in: 10800 }),
  )
  server.route("GET /iam/idp/v1/apiKeys", () => json({ message: "unavailable" }, 503))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: "r-old" })
  expect(result.type).toBe("failed")
  expect(result.error).toContain("list API keys")
  expect(server.seen.filter((request) => request.method === "POST" && request.path === "/iam/idp/v1/apiKeys")).toEqual([])
})

test("an expired console token is renewed with the stored refresh token", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-5" })
  let reads = 0
  server.route("GET /lite/console/v1/tokenplan/pool-usage", (request) => {
    reads++
    if (reads === 1) return json({ message: "Unauthenticated" }, 401)
    expect(request.headers.get("authorization")).toBe(`Bearer ${access}`)
    return json({
      pools: [{
        name: "General pool",
        pool_type: "default",
        window_5h: { limit: "10", remaining: "4" },
      }],
    })
  })
  server.route("POST /oauth2/token", (request) => {
    expect(request.form).toMatchObject({
      grant_type: "refresh_token",
      client_id: "nova",
      refresh_token: "r-old",
    })
    return json({ access_token: access, refresh_token: "r-new", expires_in: 10800 })
  })
  let saved = null
  const plugin = await SenseNovaAIAuthPlugin(
    { client: { auth: { set: async (request) => { saved = request.body } } } },
    { baseURL: `${server.origin}/v1`, consoleOrigin: server.origin },
  )
  const usage = await plugin.auth.usage(() => ({
    type: "api",
    key: "sk-account",
    metadata: { accessToken: "expired-access", refreshToken: "r-old", username: "nova-user" },
  }))
  expect(usage.signIn).toBe("renewed")
  expect(usage.user).toBe("nova-user")
  expect(usage.windows.map((w) => [w.amount, w.limit])).toEqual([[6, 10]])
  expect(saved.key).toBe("sk-account")
  expect(await unseal(saved.metadata.accessToken)).toBe(access)
  expect(await unseal(saved.metadata.refreshToken)).toBe("r-new")
  expect(server.seen.map((request) => request.path)).toEqual([
    "/lite/console/v1/tokenplan/pool-usage",
    "/oauth2/token",
    "/lite/console/v1/tokenplan/pool-usage",
  ])
})

test("a renewal saves auth.access, so the next usage keeps its quota cache", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-8" })
  let renewals = 0
  server.route("GET /lite/console/v1/tokenplan/pool-usage", (request) => {
    if (request.headers.get("authorization") !== `Bearer ${access}`) return json({ message: "Unauthenticated" }, 401)
    return json({
      pools: [{ name: "General pool", pool_type: "default", window_5h: { limit: "10", remaining: "4" } }],
    })
  })
  server.route("POST /oauth2/token", () => {
    renewals++
    return json({ access_token: access, refresh_token: "r-new", expires_in: 10800 })
  })
  let signedIn = {
    type: "api",
    key: "sk-account",
    access: "expired-access",
    metadata: { accessToken: "expired-access", refreshToken: "r-old", username: "nova-user" },
  }
  const plugin = await SenseNovaAIAuthPlugin(
    { client: { auth: { set: async (request) => { signedIn = request.body } } } },
    { baseURL: `${server.origin}/v1`, consoleOrigin: server.origin },
  )
  const first = await plugin.auth.usage(async () => signedIn)
  expect(first.signIn).toBe("renewed")
  const second = await plugin.auth.usage(async () => signedIn)
  expect(second.windows.map((w) => [w.amount, w.limit])).toEqual([[6, 10]])
  expect(renewals).toBe(1)
  expect(await unseal(signedIn.access)).toBe(access)
  expect(await unseal(signedIn.metadata.accessToken)).toBe(access)
})

test("usage reuses a console token the host already renewed instead of spending the refresh token", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-9" })
  const sealed = await seal(access)
  server.route("GET /lite/console/v1/tokenplan/pool-usage", (request) => {
    if (request.headers.get("authorization") !== `Bearer ${access}`) return json({ message: "Unauthenticated" }, 401)
    return json({
      pools: [{ name: "General pool", pool_type: "default", window_5h: { limit: "10", remaining: "4" } }],
    })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  let reads = 0
  const usage = await plugin.auth.usage(async () => {
    reads++
    if (reads === 1) {
      return {
        type: "api",
        key: "sk-account",
        access: "stale-access",
        metadata: { refreshToken: "r-old", username: "nova-user" },
      }
    }
    return {
      type: "api",
      key: "sk-account",
      access: sealed,
      metadata: { accessToken: sealed, refreshToken: "r-new", username: "nova-user" },
    }
  })
  expect(usage.signIn).toBe("renewed")
  expect(usage.windows.map((w) => [w.amount, w.limit])).toEqual([[6, 10]])
  expect(server.seen.some((request) => request.path === "/oauth2/token")).toBe(false)
})

test("a refresh token the platform refuses signs no key in", async () => {
  server = fakeSenseNova()
  server.route("POST /oauth2/token", () => json({ error: "invalid_grant", error_description: "revoked" }, 400))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token")
  const result = await method.authorize({ refreshToken: "r-dead" })
  expect(result.type).toBe("failed")
  expect(result.error).toContain("refused")
  expect(server.seen.some((request) => request.path === "/iam/idp/v1/apiKeys")).toBe(false)
})

test("an expired console token without a refresh token asks for a fresh one", async () => {
  server = fakeSenseNova()
  server.route("GET /lite/console/v1/tokenplan/pool-usage", () => json({ message: "Unauthenticated" }, 401))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const usage = await plugin.auth.usage(() => ({ type: "api", key: "sk-international", access: "expired-token" }))
  expect(usage.signIn).toBe("expired")
  expect(usage.error).toContain("Refresh token")
})

test("a refused international key does not list configured models", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () => json({ error: "Authorization Not Found" }, 401))
  const logs = []
  const plugin = await SenseNovaAIAuthPlugin(
    { client: { app: { log: ({ body }) => logs.push(body) } } },
    { baseURL: `${server.origin}/v1` },
  )
  const auth = { type: "api", key: "sk-refused" }
  expect(await plugin.auth.methods.find((method) => method.label === "API key").authorize({ apiKey: auth.key })).toEqual({
    type: "failed",
    error: "API key refused (HTTP 401)",
  })
  expect(await plugin.provider.models({ models: { pinned: {} } }, { auth })).toEqual({})
  expect(logs.some((l) => l.level === "warn" && l.message.includes("API key was refused") && l.message.includes("401"))).toBe(true)
})

test("a failed international catalogue read keeps the declared models and says why", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () => json({ message: "unavailable" }, 500))
  const logs = []
  const plugin = await SenseNovaAIAuthPlugin(
    { client: { app: { log: ({ body }) => logs.push(body) } } },
    { baseURL: `${server.origin}/v1` },
  )
  const given = { pinned: {} }
  const models = await plugin.provider.models({ models: given }, { auth: { type: "api", key: "sk-test" } })
  expect(Object.keys(models)).toEqual(["pinned"])
  expect(logs.some((l) => l.level === "warn" && l.message.includes("keeping the declared models") && l.message.includes("500"))).toBe(true)
})

test("an empty international catalogue lists no models and says why", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () => json({ data: [] }))
  const logs = []
  const plugin = await SenseNovaAIAuthPlugin(
    { client: { app: { log: ({ body }) => logs.push(body) } } },
    { baseURL: `${server.origin}/v1` },
  )
  expect(await plugin.provider.models({ models: { pinned: {} } }, { auth: { type: "api", key: "sk-test" } })).toEqual({})
  expect(logs.some((l) => l.level === "warn" && l.message.includes("came back empty"))).toBe(true)
})

test("an international catalogue with no text models lists no models and says why", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () =>
    json({ data: [{ id: "sensenova-u1.6-lite", output_modalities: ["image"] }] }),
  )
  const logs = []
  const plugin = await SenseNovaAIAuthPlugin(
    { client: { app: { log: ({ body }) => logs.push(body) } } },
    { baseURL: `${server.origin}/v1` },
  )
  expect(await plugin.provider.models({ models: { pinned: {} } }, { auth: { type: "api", key: "sk-test" } })).toEqual({})
  expect(logs.some((l) => l.level === "warn" && l.message.includes("lists no usable models"))).toBe(true)
})

test("a magpie host lists the international decision model and routes System One to its own host", async () => {
  // The international /v1/models carries sensenova-decision with
  // output_modalities ["json"]. It is not a chat model: magpie asks it through
  // System One, and the endpoint must stay on the international host rather
  // than borrowing the mainland decision constant.
  server = fakeSenseNova()
  const models = JSON.parse(readFileSync(new URL("./testdata/models-ai.json", import.meta.url), "utf8"))
  server.route("GET /v1/models", () => json(models))
  server.route("POST /sensenova-decision/v1/systemone", () =>
    json({ answers: { intent: { type: "choice", choice: "bug", confidence: 0.9 } } }),
  )
  const plugin = await SenseNovaAIAuthPlugin({ magpie: {} }, { baseURL: `${server.origin}/v1` })
  const cfg = {}
  await plugin.config(cfg)
  expect(cfg.provider["sensenova-ai"].decide).toBe(true)

  const listed = await plugin.provider.models({}, { auth: { type: "api", key: "sk-international" } })
  const decision = listed["sensenova-decision"]
  expect(decision).toBeDefined()
  expect(decision.decides).toBe(true)
  // Docs: text + image input; the live row's video is not advertised.
  expect(decision.modalities).toEqual({ input: ["text", "image"], output: ["json"] })
  expect(decision.capabilities.input).toMatchObject({ text: true, image: true, video: false })
  expect(decision.capabilities.output).toEqual({ text: false, json: true })
  expect(decision.tool_call).toBe(false)
  expect(decision.capabilities.toolcall).toBe(false)
  expect(decision.api.url).toBe(`${server.origin}/sensenova-decision/v1/systemone`)
  // It must never be offered as a chat model: Chat Completions answers 400.
  const chat = models.data.filter((m) => (m.output_modalities ?? []).includes("text")).map((m) => m.id)
  expect(chat).not.toContain("sensenova-decision")
  expect(Object.keys(listed).sort()).toEqual([
    "sensenova-6.9-flash",
    "sensenova-decision",
    "sensenova-6.8-flash-lite",
  ].sort())

  const loader = await plugin.auth.loader(async () => ({ type: "api", key: await seal("sk-international") }))
  const res = await loader.fetch(`${loader.baseURL}/v1/systemone`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${loader.apiKey}` },
    body: JSON.stringify({ model: "sensenova-decision", state: "x", questions: {} }),
  })
  expect(res.status).toBe(200)
  const asked = server.seen.find((r) => r.path === "/sensenova-decision/v1/systemone")
  expect(asked).toBeDefined()
  expect(asked.json.model).toBe("sensenova-decision")
  expect(server.seen.some((r) => r.path === "/v1/systemone")).toBe(false)
})

test("a chat host does not list the international decision model", async () => {
  server = fakeSenseNova()
  const models = JSON.parse(readFileSync(new URL("./testdata/models-ai.json", import.meta.url), "utf8"))
  server.route("GET /v1/models", () => json(models))
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${server.origin}/v1` })
  const listed = await plugin.provider.models(
    { models: { pinned: {} } },
    { auth: { type: "api", key: "sk-international" } },
  )
  expect(listed["sensenova-decision"]).toBeUndefined()
  expect(Object.keys(listed).sort()).toEqual(["sensenova-6.9-flash", "sensenova-6.8-flash-lite"].sort())
})
