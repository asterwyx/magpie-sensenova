// Tests for the streaming Chat usage ask. magpie times output speed from the
// vendor's final usage block; a relayed Chat body that doesn't ask for it
// comes back with no token count, so the wrapper adds
// stream_options.include_usage for streamed Chat Completions only.
import "./nonet.mjs"
import { expect, test } from "bun:test"
import { includeStreamUsage, streamUsageFetch } from "./lib/stream-usage.mjs"

const post = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const sent = () => {
  let body
  const fetch = streamUsageFetch((_input, init) => {
    body = JSON.parse(init.body)
    return Promise.resolve(new Response("ok"))
  })
  return { fetch, body: () => body }
}

test("a streamed Chat body asks for the vendor's final usage", async () => {
  const up = sent()
  const res = await up.fetch("/v1/chat/completions", post({ model: "m", stream: true, messages: [] }))
  expect(res.status).toBe(200)
  expect(up.body().stream_options).toEqual({ include_usage: true })
})

test("existing stream options are kept and an explicit include_usage is the client's word", async () => {
  const up = sent()
  await up.fetch("/v1/chat/completions", post({ model: "m", stream: true, stream_options: { extra: 1 } }))
  expect(up.body().stream_options).toEqual({ extra: 1, include_usage: true })

  const off = sent()
  await off.fetch("/v1/chat/completions", post({ model: "m", stream: true, stream_options: { include_usage: false } }))
  expect(off.body().stream_options).toEqual({ include_usage: false })
})

test("only streamed Chat Completions is touched", async () => {
  const whole = sent()
  await whole.fetch("/v1/chat/completions", post({ model: "m", messages: [] }))
  expect(whole.body().stream_options).toBeUndefined()

  const messages = sent()
  await messages.fetch("/v1/messages", post({ model: "m", stream: true, messages: [] }))
  expect(messages.body().stream_options).toBeUndefined()

  const responses = sent()
  await responses.fetch("/v1/responses", post({ model: "m", stream: true, input: "hi" }))
  expect(responses.body().stream_options).toBeUndefined()
})

test("a Request's body is read without being consumed, and content-length goes with the new body", async () => {
  let seen
  const fetch = streamUsageFetch((_input, init) => {
    seen = { body: JSON.parse(init.body), length: init.headers.get("content-length") }
    return Promise.resolve(new Response("ok"))
  })
  const req = new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "999" },
    body: JSON.stringify({ model: "m", stream: true, messages: [] }),
  })
  await fetch(req)
  expect(seen.body.stream_options).toEqual({ include_usage: true })
  expect(seen.length).toBeNull()
})

test("a malformed body or a malformed stream_options passes untouched", async () => {
  const badJSON = streamUsageFetch((_input, init) => Promise.resolve(new Response(init.body)))
  const raw = await (await badJSON("/v1/chat/completions", { method: "POST", body: "{not json" })).text()
  expect(raw).toBe("{not json")

  const odd = sent()
  await odd.fetch("/v1/chat/completions", post({ model: "m", stream: true, stream_options: ["x"] }))
  expect(odd.body().stream_options).toEqual(["x"])
})

test("the upstream reply, a stream included, is the very same object", async () => {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
      c.close()
    },
  })
  const upstream = new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
  const fetch = streamUsageFetch(() => Promise.resolve(upstream))
  const res = await fetch("/v1/chat/completions", post({ model: "m", stream: true, messages: [] }))
  expect(res).toBe(upstream)
  expect(await res.text()).toContain('"content":"hi"')
})

test("includeStreamUsage decides on the body alone", () => {
  expect(includeStreamUsage({ stream: true })).toBe(true)
  expect(includeStreamUsage({ stream: false })).toBe(false)
  expect(includeStreamUsage({ stream: true, stream_options: null })).toBe(true)
  expect(includeStreamUsage(null)).toBe(false)
})
