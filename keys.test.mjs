// The API-key lifecycle: one `magpie` key is reused and older ones are pruned
// by name. Everything runs against the local fake.
import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { KEY_NAME, ensureKey, findReusableKey, pruneKeys } from "./lib/keys.mjs"
import { fakeSenseNova, json } from "./fake.mjs"

let f
afterEach(() => f?.close())

const KEYS_PATH = "/lite/console/v1/metered/api-keys"

// a day apart, so "newest two" is unambiguous
const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString()

/** One account's keys, as the console lists them (plaintext api_key included). */
const keyRow = (id, n, apiKey = `sk-${id}`) => ({
  id,
  displayname: KEY_NAME,
  api_key: apiKey,
  create_time: day(n),
})

test("pruning keeps the newest two magpie keys and never touches another name", async () => {
  f = fakeSenseNova()
  const rows = [
    keyRow("k-oldest", 1),
    keyRow("k-middle", 2),
    keyRow("k-newest", 3),
    { id: "manual", displayname: "my-key", api_key: "sk-manual", create_time: day(0) },
  ]
  f.route("GET " + KEYS_PATH, () => json({ api_keys: rows, total_count: rows.length }))
  for (const r of rows) f.route("DELETE " + KEYS_PATH + "/" + r.id, () => json({}))

  const deleted = await pruneKeys("tok", { log: () => {} })
  expect(deleted).toBe(1)

  expect(f.seen.find((r) => r.method === "GET")?.query.get("key_type")).toBe("API_KEY_TYPE_TOKEN_PLAN")
  const gone = f.seen.filter((r) => r.method === "DELETE").map((r) => r.path.split("/").pop())
  expect(gone).toEqual(["k-oldest"])
})

test("the key in use is never pruned, even when it is the oldest", async () => {
  f = fakeSenseNova()
  const rows = [keyRow("k-oldest", 1, "sk-active-abcd"), keyRow("k-middle", 2), keyRow("k-newest", 3)]
  f.route("GET " + KEYS_PATH, () => json({ api_keys: rows, total_count: 3 }))
  for (const r of rows) f.route("DELETE " + KEYS_PATH + "/" + r.id, () => json({}))

  const deleted = await pruneKeys("tok", { activeSuffix: "abcd", log: () => {} })
  expect(deleted).toBe(0)
  expect(f.seen.filter((r) => r.method === "DELETE")).toEqual([])
})

test("reuse picks the newest working magpie key and ignores other names", async () => {
  f = fakeSenseNova()
  const rows = [
    keyRow("k-dead", 4, "sk-dead"),
    keyRow("k-new", 3, "sk-new"),
    keyRow("k-old", 1, "sk-old"),
    { id: "manual", displayname: "my-key", api_key: "sk-manual", create_time: day(5) },
  ]
  f.route("GET " + KEYS_PATH, () => json({ api_keys: rows, total_count: rows.length }))
  f.route("GET /models", (r) =>
    r.headers.get("authorization") === "Bearer sk-dead" ? json({}, 401) : json({ data: [] }))

  const reused = await findReusableKey("tok", f.origin)
  expect(reused).toBe("sk-new")
})

test("a full account with no key to reuse is a key_limit error, not a deletion", async () => {
  f = fakeSenseNova()
  const rows = Array.from({ length: 20 }, (_, i) => keyRow(`k-${i + 1}`, i + 1))
  f.route("GET " + KEYS_PATH, () => json({ api_keys: rows, total_count: 20 }))
  f.route("GET /models", () => json({}, 401))

  const err = await ensureKey("tok", { baseURL: f.origin }).then(() => null, (e) => e)
  expect(err?.code).toBe("key_limit")
  expect(f.seen.filter((r) => r.method === "DELETE")).toEqual([])
})
