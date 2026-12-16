// Tests for the bounded resend of SenseNova's `safety check failed` 400.
// Run: bun test safety-retry.test.mjs
import "./nonet.mjs"
import { expect, test } from "bun:test"
import { isSafetyCheckResponse, safetyRetryFetch } from "./lib/safety-retry.mjs"

const SAFETY_400 = JSON.stringify({
  error: { message: "safety check failed", type: "failed_precondition_error", code: "9", param: "9" },
  request_id: "req-9f9f7bd7af0647ce",
})

const safetyResponse = () =>
  new Response(SAFETY_400, {
    status: 400,
    headers: { "content-type": "application/json", "request-id": "req-9f9f7bd7af0647ce" },
  })

const okResponse = () => new Response("ok", { status: 200 })

const post = (body = '{"model":"sensenova-6.8-flash-lite","messages":[]}') => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body,
})

test("a safety check 400 is resent twice, then the vendor error and its request id are returned", async () => {
  let calls = 0
  const logs = []
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return safetyResponse()
    },
    { backoff: [1, 1], log: (level, message) => logs.push({ level, message }) },
  )

  const res = await fetch("https://example.test/v1/chat/completions", post())

  expect(calls).toBe(3)
  expect(res.status).toBe(400)
  // the final vendor response is untouched: both request ids survive
  expect(res.headers.get("request-id")).toBe("req-9f9f7bd7af0647ce")
  expect((await res.json()).request_id).toBe("req-9f9f7bd7af0647ce")
  expect(logs.filter((l) => l.message.includes("retrying in")).length).toBe(2)
  expect(logs.some((l) => l.message.includes("after 2 retries"))).toBe(true)
})

test("a safety check 400 that clears on the next send returns that answer", async () => {
  let calls = 0
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return calls === 1 ? safetyResponse() : okResponse()
    },
    { backoff: [1, 1] },
  )

  const res = await fetch("https://example.test/v1/chat/completions", post())

  expect(calls).toBe(2)
  expect(res.status).toBe(200)
  expect(await res.text()).toBe("ok")
})

test("other 400s are never resent", async () => {
  let calls = 0
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return new Response(
        JSON.stringify({ error: { message: "invalid temperature", type: "invalid_request_error", code: "3" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      )
    },
    { backoff: [1, 1] },
  )

  const res = await fetch("https://example.test/v1/chat/completions", post())

  expect(calls).toBe(1)
  expect(res.status).toBe(400)
})

test("failed_precondition_error with another message is not this error", async () => {
  let calls = 0
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return new Response(
        JSON.stringify({ error: { message: "engine unavailable", type: "failed_precondition_error", code: "9" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      )
    },
    { backoff: [1, 1] },
  )

  await fetch("https://example.test/v1/chat/completions", post())

  expect(calls).toBe(1)
})

test("safety check wording under another error type is not resent", async () => {
  let calls = 0
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return new Response(
        JSON.stringify({ error: { message: "safety check failed", type: "invalid_request_error", code: "3" } }),
        { status: 400, headers: { "content-type": "application/json" } },
      )
    },
    { backoff: [1, 1] },
  )

  await fetch("https://example.test/v1/chat/completions", post())

  expect(calls).toBe(1)
})

test("a 500 is never resent", async () => {
  let calls = 0
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return new Response("upstream failed", { status: 500 })
    },
    { backoff: [1, 1] },
  )

  await fetch("https://example.test/v1/chat/completions", post())

  expect(calls).toBe(1)
})

test("a one-shot body is not resent", async () => {
  let calls = 0
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return safetyResponse()
    },
    { backoff: [1, 1] },
  )

  const res = await fetch("https://example.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new Blob(["{}"]).stream(),
  })

  expect(calls).toBe(1)
  expect(res.status).toBe(400)
})

test("a Request body is replayed with the same bytes", async () => {
  const bodies = []
  const fetch = safetyRetryFetch(
    async (input) => {
      bodies.push(await new Request(input).text())
      return bodies.length === 1 ? safetyResponse() : okResponse()
    },
    { backoff: [1, 1] },
  )

  const request = new Request("https://example.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: post().body,
  })
  const res = await fetch(request)

  expect(res.status).toBe(200)
  expect(bodies).toEqual([post().body, post().body])
})

test("an abort during the backoff stops the resend", async () => {
  let calls = 0
  const controller = new AbortController()
  const fetch = safetyRetryFetch(
    async () => {
      calls++
      return safetyResponse()
    },
    { backoff: [1_000, 1_000] },
  )

  const pending = fetch("https://example.test/v1/chat/completions", { ...post(), signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  const res = await pending

  expect(calls).toBe(1)
  expect(res.status).toBe(400)
})

test("isSafetyCheckResponse matches only the vendor's exact shape", async () => {
  expect(await isSafetyCheckResponse(safetyResponse())).toBe(true)
  expect(
    await isSafetyCheckResponse(
      new Response(JSON.stringify({ error: { message: "safety check failed", type: "invalid_request_error" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    ),
  ).toBe(false)
  expect(
    await isSafetyCheckResponse(
      new Response(JSON.stringify({ error: { message: "engine unavailable", type: "failed_precondition_error" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    ),
  ).toBe(false)
})
