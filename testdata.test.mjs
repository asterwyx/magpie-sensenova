// The parsers against the platform's literal bytes. testdata/ holds one
// real /v1/models reply and one real pool-usage reply from a free Token Plan
// account (only the account's pool ids are replaced), so what the fake serves
// is what the console actually sent — including its numbers as strings.
import "./nonet.mjs"
import { readFileSync } from "node:fs"
import { afterEach, expect, test } from "bun:test"
import { SenseNovaAuthPlugin, _internal } from "./index.mjs"
import { fakeSenseNova, json } from "./fake.mjs"
import { chatModels, extractModels } from "./lib/models.mjs"

let f
afterEach(() => f?.close())

const load = (name) => JSON.parse(readFileSync(new URL("./testdata/" + name, import.meta.url), "utf8"))
const POOLS = load("pool-usage.json")
const MODELS = load("models.json")

const auth = { type: "oauth", access: "tok", refresh: "r", expires: Date.now() + 3600_000, accountId: "acct", apiKey: "sk-test" }

test("the real pools become one window per pool per span, with the models each covers", () => {
  const u = _internal.usageOf(POOLS.pools)
  // two pools × (5h, 7d): the console's own numbers, which arrive as strings
  expect(u.windows.map((w) => w.name)).toEqual([
    "通用积分池 · 5 hours",
    "通用积分池 · 7 days",
    "Flash-Lite积分池 · 5 hours",
    "Flash-Lite积分池 · 7 days",
  ])
  // the default pool leads, so its meters show whatever groups by model
  expect(u.windows[0].models).toContain("glm-5.2")
  expect(u.windows[0].models.length).toBe(19)
  expect(u.windows[2].models).toEqual(["sensenova-6.7-flash-lite", "sensenova-6.8-flash-lite"])
  // the counts are the console's, the share is computed from them
  expect(u.windows[0].display).toBe("120000 / 120000")
  expect(u.windows[0].used).toBe(100)
  expect(u.windows[1].display).toBe("438285.55 / 1200000")
  // reset_at is epoch seconds, turned into a time the GUI can count down to
  expect(new Date(u.windows[0].resetsAt).getTime()).toBe(1793483140 * 1000)
  // a grant of 0 is no balance to show
  expect(u.balance).toBeUndefined()
})

test("the real catalogue is filtered to what this account's plan can chat with", async () => {
  f = fakeSenseNova()
  f.route("GET /models", () => json(MODELS))
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(POOLS))
  const p = await SenseNovaAuthPlugin({ client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  // the catalogue serves eight, all of them marked "tokenplan"; the plan's
  // pools cover seven of those. One only draws images and one answers only
  // through System One, so neither is a chat model this host lists.
  expect(MODELS.data.length).toBe(8)
  expect(Object.keys(models).sort()).toEqual([
    "deepseek-flash",
    "deepseek-v4-flash",
    "glm-5.2",
    "kimi-k3",
    "sensenova-6.8-flash-lite",
  ])
  // the one the plan doesn't cover is left out: the vendor answers 403 to it
  expect(models["deepseek-v4.1-flash"]).toBeUndefined()
  // the one that draws is left out: a chat endpoint answers 404 to it
  expect(models["sensenova-u1.5-lite"]).toBeUndefined()
  // the decision model is left out of a chat host's listing
  expect(models["sensenova-decision"]).toBeUndefined()
})

test("the live catalogue supplies limits while the directory supplies capabilities", async () => {
  f = fakeSenseNova()
  f.route("GET /models", () => json(MODELS))
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(POOLS))
  const p = await SenseNovaAuthPlugin({ client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  const byId = Object.fromEntries(MODELS.data.map((m) => [m.id, m]))
  // deepseek output limits are the measured max_tokens bounds, not the
  // catalogue's conservative max_output_length (2026-10-29, a real account:
  // [1, 393216] / [1, 384000]); the catalogue's own numbers would cut an
  // agent's output to a sixth
  const MEASURED = { "deepseek-flash": 393216, "deepseek-v4-flash": 384000 };
  // what platform.sensenova.cn/docs says each model takes; /v1/models does not
  // get to shrink it (deepseek-flash and kimi-k3 are listed as text-only there)
  const DOCUMENTED_INPUT = {
    "deepseek-flash": ["text", "image", "video"],
    "deepseek-v4-flash": ["text"],
    "kimi-k3": ["text", "image"],
    "glm-5.2": ["text"],
    "sensenova-6.8-flash-lite": ["text", "image"],
  }
  for (const id of Object.keys(models)) {
    expect(models[id].limit).toEqual({
      context: byId[id].context_length,
      output: MEASURED[id] ?? byId[id].max_output_length,
    })
    expect(models[id].modalities.input).toEqual(DOCUMENTED_INPUT[id])
    expect(models[id].capabilities.input.image).toBe(DOCUMENTED_INPUT[id].includes("image"))
    expect(models[id].capabilities.input.video).toBe(DOCUMENTED_INPUT[id].includes("video"))
  }
  // the model that only draws is left out of a chat provider's listing (the
  // browser host would list it for magpie's Drawers; this plugin instance has
  // no magpie input, so the chat convention holds)
  expect(models["sensenova-u1.5-lite"]).toBeUndefined()
})

test("a text-only live row cannot erase a documented model's image or video input", async () => {
  // Regression: the raw /v1/models rows for these two advertise text only.
  // The module rule is capability from the docs, limits from the API.
  f = fakeSenseNova()
  f.route("GET /models", () => json(MODELS))
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(POOLS))
  const p = await SenseNovaAuthPlugin({ client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  // deepseek-flash: docs list text + image + video (video on Chat Completions)
  expect(models["deepseek-flash"].modalities.input).toEqual(["text", "image", "video"])
  expect(models["deepseek-flash"].capabilities.input).toMatchObject({ image: true, video: true })
  // kimi-k3: docs list native vision, so image input survives the text-only row
  expect(models["kimi-k3"].modalities.input).toEqual(["text", "image"])
  expect(models["kimi-k3"].capabilities.input).toMatchObject({ image: true })
})

test("a magpie host lists the drawing model as one that outputs images", async () => {
  // magpie's Drawers pick image models from provider.models, so the live
  // listing must say what the catalogue says: u1.5-lite draws, it does not chat
  f = fakeSenseNova()
  f.route("GET /models", () => json(MODELS))
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(POOLS))
  const p = await SenseNovaAuthPlugin({ magpie: {}, client: { auth: { set: async () => {} } } })
  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  expect(Object.keys(models)).toContain("sensenova-u1.5-lite")
  expect(models["sensenova-u1.5-lite"].modalities.output).toEqual(["image"])
  expect(models["sensenova-u1.5-lite"].capabilities.output).toEqual({ text: false, image: true })
  // the images API takes no tools
  expect(models["sensenova-u1.5-lite"].tool_call).toBe(false)
  expect(models["sensenova-u1.5-lite"].capabilities.toolcall).toBe(false)
  // a chat model keeps the text-only shape
  expect(models["deepseek-flash"].modalities.output).toEqual(["text"])
  expect(models["deepseek-flash"].capabilities.output).toEqual({ text: true })
  // the capability and the flag beside it say the same thing
  for (const m of Object.values(models)) expect(m.capabilities.toolcall).toBe(m.tool_call)
})

test("a magpie host lists the decision model as System One, not chat", async () => {
  // /v1/models now carries sensenova-decision with output_modalities ["json"].
  // It is not a Chat Completions model: magpie asks it through System One, and
  // its URL sits beside the chat base, so the loader's fetch routes
  // /v1/systemone to the vendor's decision path.
  f = fakeSenseNova()
  f.route("GET /models", () => json(MODELS))
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(POOLS))
  f.route("POST /sensenova-decision/v1/systemone", () =>
    json({ answers: { intent: { type: "choice", choice: "bug", confidence: 0.9 } } }),
  )
  const p = await SenseNovaAuthPlugin({
    magpie: {},
    client: { auth: { set: async () => {} } },
  })
  const cfg = {}
  await p.config(cfg)
  expect(cfg.provider["sensenova-token-plan"].decide).toBe(true)

  const models = await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth })
  const decision = models["sensenova-decision"]
  expect(decision).toBeDefined()
  expect(decision.decides).toBe(true)
  // Docs: text + image input. /v1/models also lists video, but the API does
  // not support it yet, so it is not advertised.
  expect(decision.modalities).toEqual({ input: ["text", "image"], output: ["json"] })
  expect(decision.capabilities.input).toMatchObject({ text: true, image: true, video: false })
  expect(decision.capabilities.output).toEqual({ text: false, json: true })
  expect(decision.limit).toEqual({ context: 0, output: 0 })
  expect(decision.tool_call).toBe(false)
  expect(decision.capabilities.toolcall).toBe(false)
  // The endpoint follows the provider's base, so a local fake stays local and
  // the production mainland base gives the mainland decision base.
  expect(decision.api.url).toBe(`${f.origin}/sensenova-decision/v1/systemone`)
  // It must never be offered as a chat model: Chat Completions answers 400.
  const chat = chatModels(extractModels(MODELS)).map((m) => m.id)
  expect(chat).not.toContain("sensenova-decision")
  expect(chat).toContain("deepseek-flash")

  const loader = await p.auth.loader(async () => auth)
  const res = await loader.fetch(`${loader.baseURL}/v1/systemone`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${loader.apiKey}` },
    body: JSON.stringify({ model: "sensenova-decision", state: "x", questions: {} }),
  })
  expect(res.status).toBe(200)
  const asked = f.seen.find((r) => r.path === "/sensenova-decision/v1/systemone")
  expect(asked).toBeDefined()
  expect(asked.json.model).toBe("sensenova-decision")
  expect(f.seen.some((r) => r.path === "/v1/systemone")).toBe(false)
})

test("the bootstrap list is a subset of what the plan and catalogue agree on", async () => {
  // config() declares models before any account is read: those ids must be
  // ones a free Token Plan account can actually call, or a cold host would
  // offer a model the vendor refuses
  f = fakeSenseNova()
  f.route("GET /models", () => json(MODELS))
  f.route("GET /lite/console/v1/tokenplan/pool-usage", () => json(POOLS))
  const p = await SenseNovaAuthPlugin({ client: { auth: { set: async () => {} } } })
  const cfg = {}
  await p.config(cfg)
  const declared = Object.keys(cfg.provider["sensenova-token-plan"].models)
  const listed = Object.keys(await p.provider.models({ id: "sensenova-token-plan", models: {} }, { auth }))
  expect(declared.sort()).toEqual(listed.sort())
})
