// The OpenCode 2.x adapter as 2.x loads it: its default export, and the hooks
// a 1.x plugin exposes, proxied onto a 2.x context by setup().
import "./nonet.mjs"
import { readFileSync } from "node:fs"
import { expect, test } from "bun:test"
import opencode2, { setup } from "./opencode2.mjs"

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const AUTH_ID = "sensenova-ai"

// the 2.x credential the bridge reads: a 1.x sign-in's result kept whole
const CREDENTIAL = {
  type: "oauth",
  methodID: "v1-0",
  access: "",
  refresh: "",
  expires: 0,
  metadata: { v1: { type: "api", key: "sk-account" } },
}

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

// a 2.x context, with the calls the bridge makes recorded; the 1.x plugin is
// the package's opencode.mjs face as magpie's host runs it.
function harness() {
  const calls = { methods: [], providers: [], sdk: [], models: undefined, reloads: 0, modelReloads: 0 }
  const served = []
  const done = deferred()
  const connection = { type: "credential", id: "cred-1" }

  const ctx = {
    location: { directory: "/work" },
    storage: { async get() {}, async set() {} },
    integration: {
      connection: {
        async active(id) {
          return id === AUTH_ID ? connection : undefined
        },
        async resolve() {
          return CREDENTIAL
        },
      },
      async transform(fn) {
        fn({ update() {}, method: { update(m) { calls.methods.push(m) } } })
      },
    },
    provider: {
      async transform(fn) {
        fn({ add(p) { calls.providers.push(p) } })
      },
      async reload() {
        calls.reloads++
      },
    },
    model: {
      async reload() {
        calls.modelReloads++
        done.resolve()
      },
    },
    aisdk: {
      async hook(kind, fn, opts) {
        calls.sdk.push({ kind, fn, opts })
      },
    },
  }

  const mod = {
    Plugin: async () => ({
      auth: {
        provider: AUTH_ID,
        methods: [
          {
            type: "api",
            label: "API key",
            prompts: [{ key: "apiKey", message: "API key" }],
            async authorize(input) {
              return { type: "success", key: input.apiKey }
            },
          },
        ],
        async loader(getAuth) {
          const a = await getAuth()
          return {
            baseURL: "https://loader.example.com/v1",
            apiKey: a?.key,
            headers: { "x-loader": "1" },
            async fetch(url, init) {
              served.push({ url, headers: new Headers(init.headers) })
              return new Response("ok")
            },
          }
        },
      },
      config(cfg) {
        cfg.provider[AUTH_ID] = {
          name: "SenseNova AI",
          npm: "@ai-sdk/openai-compatible",
          api: "https://config.example.com/v1",
          models: { "glm-5": { name: "glm-5", limit: { context: 4096, output: 1024 } } },
        }
      },
      provider: {
        id: AUTH_ID,
        async models(provider, context) {
          calls.models = { provider, context }
          return { "live-model": { name: "live-model", limit: { context: 8192, output: 2048 } } }
        },
      },
    }),
  }

  return { ctx, mod, calls, served, done: done.promise }
}

test("the default export is the 2.x face of the package", () => {
  expect(opencode2.id).toBe(pkg.name)
  expect(typeof opencode2.setup).toBe("function")
})

test("setup registers the 1.x sign-in methods and the config provider", async () => {
  const { ctx, mod, calls } = harness()
  await setup(ctx, mod)

  expect(calls.methods.length).toBe(1)
  const signIn = calls.methods[0]
  expect(signIn.integrationID).toBe(AUTH_ID)
  expect(signIn.method).toEqual({
    id: "v1-0",
    type: "oauth",
    label: "API key",
    form: [{ key: "apiKey", type: "string", title: "API key", required: true }],
  })
  // the method's authorize hands 2.x a credential, not the 1.x result
  const started = await signIn.authorize({ apiKey: "sk-form" })
  const credential = await started.callback
  expect(credential.access).toBe("sk-form")
  expect(credential.metadata.v1).toEqual({ type: "api", key: "sk-form" })

  expect(calls.providers.length).toBe(1)
  const { info, models } = calls.providers[0]
  expect(info.id).toBe(AUTH_ID)
  expect(info.integrationID).toBe(AUTH_ID)
  expect(info.package).toBe("aisdk:@ai-sdk/openai-compatible@2.0.41")
  expect(info.settings.baseURL).toBe("https://config.example.com/v1")
  expect(models.map((m) => m.id)).toEqual(["glm-5"])
  expect(models[0].capabilities.input).toEqual(["text"])
})

test("setup proxies provider.models and auth.loader", async () => {
  const { ctx, mod, calls, served, done } = harness()
  await setup(ctx, mod)
  await done

  expect(calls.models.provider).toMatchObject({ id: AUTH_ID, name: "SenseNova AI", source: "config" })
  expect(calls.models.provider.models["glm-5"].id).toBe("glm-5")
  expect(calls.models.context.auth).toEqual({ type: "api", key: "sk-account" })
  expect(calls.reloads).toBe(1)
  expect(calls.modelReloads).toBe(1)

  const hook = calls.sdk.find((h) => h.kind === "sdk" && h.opts.providerID === AUTH_ID)
  expect(hook).toBeTruthy()
  const options = { baseURL: "https://config.example.com/v1", apiKey: "not-used", headers: {} }
  await hook.fn({ options })
  expect(options.apiKey).toBe("opencode2-v1-key")
  expect(typeof options.fetch).toBe("function")

  // the loader's base URL, key and headers replace what the SDK sent
  const response = await options.fetch("https://config.example.com/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer opencode2-v1-key", "content-type": "application/json" },
    body: "{}",
  })
  expect(response.status).toBe(200)
  expect(served.length).toBe(1)
  expect(served[0].url).toBe("https://loader.example.com/v1/chat/completions")
  expect(served[0].headers.get("authorization")).toBe("Bearer sk-account")
  expect(served[0].headers.get("x-loader")).toBe("1")
})
