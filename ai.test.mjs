import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { SenseNovaAIAuthPlugin, SenseNovaAuthPlugin } from "./opencode.mjs"
import { fakeSenseNova, json, jwtOf } from "./fake.mjs"
import { AI_CONSOLE_ORIGIN, completeAISignIn } from "./lib/ai.mjs"
import { readConsoleAccessToken } from "./lib/browser.mjs"
import { unseal } from "./lib/dpapi.mjs"

let server
afterEach(() => server?.close())

test("OpenCode exposes separate international and mainland providers", async () => {
  const international = await SenseNovaAIAuthPlugin({}, { browser: "/dev/null/nonexistent-chromium" })
  const mainland = await SenseNovaAuthPlugin()
  const cfg = {}
  await international.config(cfg)
  await mainland.config(cfg)
  expect(cfg.provider["sensenova-ai"]).toEqual({
    name: "SenseNova AI",
    api: "https://token.sensenova.ai/v1",
    npm: "@ai-sdk/openai-compatible",
    models: {},
  })
  expect(cfg.provider["sensenova-token-plan"].api).toBe("https://token.sensenova.cn/v1")
  expect(international.provider.id).toBe(international.auth.provider)
  expect(international.auth.methods.map((method) => method.type)).toEqual(["oauth", "api", "api", "api"])
  expect(international.auth.methods.map((method) => method.label)).toContain("Console token (remote sign-in)")
  expect(international.auth.methods.map((method) => method.label)).toContain("Refresh token (remote sign-in)")
  expect(international.auth.methods[0].label).toContain("remote")
  expect(typeof international.auth.usage).toBe("function")
  expect(international.auth.refresh).toBeUndefined()
})

test("remote browser sign-in opens the official key page without launching Chromium", async () => {
  server = fakeSenseNova()
  const baseURL = `${server.origin}/v1`
  server.route("GET /v1/models", (request) => {
    expect(request.headers.get("authorization")).toBe("Bearer sk-remote")
    return json({ data: [] })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL, browser: "/dev/null/nonexistent-chromium" })
  const signIn = await plugin.auth.methods[0].authorize()
  expect(signIn.url).toBe(`${AI_CONSOLE_ORIGIN}/console/keys`)
  expect(signIn.opened).toBeUndefined()
  expect(signIn.method).toBe("code")
  const result = await signIn.callback(" sk-remote ")
  expect(result.type).toBe("success")
  expect(await plugin.auth.loader(() => ({ type: "api", key: result.key }))).toEqual({ baseURL, apiKey: "sk-remote" })
  expect(server.seen).toHaveLength(1)
})

test("remote browser sign-in rejects a callback URL and unverified keys", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", (request) => json({}, request.headers.get("authorization") === "Bearer sk-invalid" ? 401 : 503))
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${server.origin}/v1` })
  const { callback } = await plugin.auth.methods[0].authorize()
  expect(await callback(`${AI_CONSOLE_ORIGIN}/?code=not-a-key`)).toMatchObject({ type: "failed" })
  expect(server.seen).toHaveLength(0)
  expect(await callback("sk-invalid")).toEqual({ type: "failed", error: "API key refused (HTTP 401)" })
  expect(await callback("sk-unverified")).toEqual({ type: "failed", error: "Could not verify the SenseNova AI API key; try again." })
  expect(server.seen).toHaveLength(2)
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
  expect(loader).toEqual({ baseURL, apiKey: "sk-international" })
  const models = await plugin.provider.models({}, { auth })
  expect(Object.keys(models)).toEqual(["sensenova-6.8-flash"])
  expect(models["sensenova-6.8-flash"].limit).toEqual({ context: 1048576, output: 131072 })
  expect(models["sensenova-6.8-flash"].capabilities.input.image).toBe(true)
  const reply = await fetch(`${loader.baseURL}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${loader.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: models["sensenova-6.8-flash"].id, messages: [{ role: "user", content: "Hi" }] }),
  })
  expect((await reply.json()).choices[0].message.content).toBe("Hello")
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

test("a local browser sign-in's console token reads the international credit pools", async () => {
  server = fakeSenseNova()
  server.route("GET /lite/console/v1/tokenplan/pool-usage", (request) => {
    expect(request.headers.get("authorization")).toBe("Bearer console-token")
    return json({
      plan: { name: "Free Plan" },
      pools: [{
        name: "General pool",
        pool_type: "default",
        window_5h: { limit: "1000", remaining: "250", reset_at: "1730000000" },
        window_7d: { limit: "5000", remaining: "1500", reset_at: "1730000000" },
        grant_balance: "12.5",
      }],
    })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const usage = await plugin.auth.usage(() => ({ type: "api", key: "sk-international", access: "console-token" }))
  expect(usage.plan).toBe("Free Plan")
  expect(usage.windows.map((w) => [w.amount, w.limit])).toEqual([[750, 1000], [3500, 5000]])
  expect(usage.balance).toBe("12.5 积分")
  expect(server.seen.map((request) => request.path)).toEqual(["/lite/console/v1/tokenplan/pool-usage"])
})

test("a pasted console token signs in remotely, creates a key and reads credits", async () => {
  server = fakeSenseNova()
  const token = jwtOf({ ext: { username: "nova-user" }, sub: "uid-1" })
  server.route("GET /lite/console/v1/tokenplan/pool-usage", (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
    return json({
      plan: { name: "Free Plan" },
      pools: [{
        name: "General pool",
        pool_type: "default",
        window_5h: { limit: "100", remaining: "40", reset_at: "1730000000" },
      }],
    })
  })
  server.route("POST /iam/idp/v1/apiKeys", (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${token}`)
    expect(request.json).toMatchObject({ displayname: expect.stringMatching(/^magpie-/) })
    return json({ api_key_plain: "sk-remote-console" })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Console token (remote sign-in)")
  const result = await method.authorize({ accessToken: ` Bearer ${token} ` })
  expect(result.type).toBe("success")
  expect(await unseal(result.key)).toBe("sk-remote-console")
  expect(await unseal(result.metadata.accessToken)).toBe(token)
  const usage = await plugin.auth.usage(() => ({ type: "api", key: result.key, metadata: result.metadata }))
  expect(usage.plan).toBe("Free Plan")
  expect(usage.windows.map((w) => [w.amount, w.limit])).toEqual([[60, 100]])
  expect(server.seen.map((request) => request.path)).toEqual([
    "/lite/console/v1/tokenplan/pool-usage",
    "/iam/idp/v1/apiKeys",
    "/lite/console/v1/tokenplan/pool-usage",
  ])
})

test("a console token the platform refuses signs no key in", async () => {
  server = fakeSenseNova()
  server.route("GET /lite/console/v1/tokenplan/pool-usage", () => json({ message: "Unauthenticated" }, 401))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Console token (remote sign-in)")
  const result = await method.authorize({ accessToken: jwtOf({ sub: "uid-2" }) })
  expect(result.type).toBe("failed")
  expect(result.error).toContain("refused")
  expect(server.seen.some((request) => request.path === "/iam/idp/v1/apiKeys")).toBe(false)
})

test("the console-token method takes the token, not a login URL", async () => {
  server = fakeSenseNova()
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Console token (remote sign-in)")
  expect(method.prompts[0].validate("https://platform.sensenova.ai/?code=x")).toBeTruthy()
  expect(method.prompts[0].validate(jwtOf({ sub: "uid-3" }))).toBeUndefined()
  expect(server.seen).toHaveLength(0)
})

test("a refresh token signs in remotely and keeps both tokens", async () => {
  server = fakeSenseNova()
  const access = jwtOf({ ext: { username: "nova-user" }, sub: "uid-4" })
  server.route("POST /oauth2/token", (request) => {
    expect(request.form).toMatchObject({
      grant_type: "refresh_token",
      client_id: "nova",
      refresh_token: "r-old",
    })
    return json({ access_token: access, refresh_token: "r-new", expires_in: 10800 })
  })
  server.route("POST /iam/idp/v1/apiKeys", (request) => {
    expect(request.headers.get("authorization")).toBe(`Bearer ${access}`)
    return json({ api_key_plain: "sk-refresh-console" })
  })
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token (remote sign-in)")
  const result = await method.authorize({ refreshToken: JSON.stringify({ refresh_token: "r-old" }) })
  expect(result.type).toBe("success")
  expect(await unseal(result.key)).toBe("sk-refresh-console")
  expect(await unseal(result.metadata.accessToken)).toBe(access)
  expect(await unseal(result.metadata.refreshToken)).toBe("r-new")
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
    metadata: { accessToken: "expired-access", refreshToken: "r-old" },
  }))
  expect(usage.signIn).toBe("renewed")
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

test("a refresh token the platform refuses signs no key in", async () => {
  server = fakeSenseNova()
  server.route("POST /oauth2/token", () => json({ error: "invalid_grant", error_description: "revoked" }, 400))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const method = plugin.auth.methods.find((entry) => entry.label === "Refresh token (remote sign-in)")
  const result = await method.authorize({ refreshToken: "r-dead" })
  expect(result.type).toBe("failed")
  expect(result.error).toContain("refused")
  expect(server.seen.some((request) => request.path === "/iam/idp/v1/apiKeys")).toBe(false)
})

test("an expired international console token asks for a fresh browser sign-in", async () => {
  server = fakeSenseNova()
  server.route("GET /lite/console/v1/tokenplan/pool-usage", () => json({ message: "Unauthenticated" }, 401))
  const plugin = await SenseNovaAIAuthPlugin({}, {
    baseURL: `${server.origin}/v1`,
    consoleOrigin: server.origin,
  })
  const usage = await plugin.auth.usage(() => ({ type: "api", key: "sk-international", access: "expired-token" }))
  expect(usage.signIn).toBe("expired")
  expect(usage.error).toContain("Local browser sign-in")
})

test("a refused international key does not list configured models", async () => {
  server = fakeSenseNova()
  server.route("GET /v1/models", () => json({ error: "Authorization Not Found" }, 401))
  const plugin = await SenseNovaAIAuthPlugin({}, { baseURL: `${server.origin}/v1` })
  const auth = { type: "api", key: "sk-refused" }
  expect(await plugin.auth.methods.find((method) => method.label === "API key").authorize({ apiKey: auth.key })).toEqual({
    type: "failed",
    error: "API key refused (HTTP 401)",
  })
  expect(await plugin.provider.models({ models: { pinned: {} } }, { auth })).toEqual({})
})

test("web login reads storage only for the exact international top-level origin", async () => {
  let origin = "https://accounts.google.com"
  let reads = 0
  const cdp = {
    async send(method, params) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { securityOrigin: origin } } }
      expect(method).toBe("DOMStorage.getDOMStorageItems")
      expect(params.storageId).toEqual({ securityOrigin: AI_CONSOLE_ORIGIN, isLocalStorage: true })
      reads++
      return { entries: [["access_token", "console-token"]] }
    },
  }
  expect(await readConsoleAccessToken(cdp, AI_CONSOLE_ORIGIN)).toBe("")
  origin = "https://platform.sensenova.ai.example.com"
  expect(await readConsoleAccessToken(cdp, AI_CONSOLE_ORIGIN)).toBe("")
  expect(reads).toBe(0)
  origin = AI_CONSOLE_ORIGIN
  expect(await readConsoleAccessToken(cdp, AI_CONSOLE_ORIGIN)).toBe("console-token")
})

test("browser sign-in creates a key at the international IAM and keeps the console token for credits", async () => {
  let closed = 0
  const session = { result: Promise.resolve("console-token"), close: async () => { closed++ } }
  const result = await completeAISignIn(session, {
    async fetchImpl(url, request) {
      expect(url).toBe("https://iam.ms-sc-01.maoshanwangtechapi.com/iam/idp/v1/apiKeys")
      expect(request.method).toBe("POST")
      expect(request.headers.Authorization).toBe("Bearer console-token")
      expect(request.redirect).toBe("error")
      expect(JSON.parse(request.body).displayname).toStartWith("magpie-")
      return json({ api_key_plain: "sk-from-browser", api_key: "sk-*****" })
    },
  })
  expect(result.type).toBe("success")
  expect(await unseal(result.access)).toBe("console-token")
  expect(await unseal(result.metadata.accessToken)).toBe("console-token")
  expect(result.refresh).toBeUndefined()
  const plugin = await SenseNovaAIAuthPlugin()
  expect(await plugin.auth.loader(() => ({ type: "api", key: result.key }))).toEqual({
    baseURL: "https://token.sensenova.ai/v1",
    apiKey: "sk-from-browser",
  })
  expect(closed).toBe(1)
})

test("a failed key creation still closes the login window", async () => {
  let closed = 0
  const session = { result: Promise.resolve("console-token"), close: async () => { closed++ } }
  const result = await completeAISignIn(session, { fetchImpl: async () => json({}, 403) })
  expect(result).toEqual({ type: "failed", error: "SenseNova AI could not create an API key (HTTP 403)" })
  expect(closed).toBe(1)
})
