// Automatic password re-sign-in: a password sign-in saves the sealed account
// password; when its refresh token is rejected with invalid_grant, the plugin
// signs in once with that password and returns a complete auth record.
import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import { SenseNovaAuthPlugin, _internal } from "./index.mjs"
import { isSealed, unseal } from "./lib/dpapi.mjs"
import { fakeSenseNova, json, jwksOf } from "./fake.mjs"

let f
afterEach(() => {
  f?.close()
  f = undefined
})

const JWKS_PATH = "/.well-known/jwks.json"
const AUTH_PATH = "/oauth2/auth"
const IAM_PATH = "/iam/authn/v1/auth/nova/login"
const USAGE_PATH = "/lite/console/v1/tokenplan/pool-usage"
const KEYS_PATH = "/lite/console/v1/metered/api-keys"
const PASSWORD = "super-secret-pw"

const tokenPath = () => new URL(_internal.ENDPOINTS.token).pathname
const sealed = (value) => _internal.seal(value)
const jsonError = (error, description = "") =>
  json(description ? { error, error_description: description } : { error }, 400)

let authState = ""
function authRedirect(req) {
  const state = req.query.get("state")
  authState = state
  const redirectUri = req.query.get("redirect_uri")
  return new Response(null, {
    status: 302,
    headers: {
      location: redirectUri + "?login_challenge=challenge-abc&state=" + state,
      "set-cookie": "sid=test-cookie; Path=/",
    },
  })
}

function iamAccept(req) {
  expect(req.json?.is_encrypt).toBe(true)
  expect(String(req.json?.password ?? "").split(".").length).toBe(5)
  expect(req.json?.challenge).toBe("challenge-abc")
  expect(req.headers.get("cookie") ?? "").toContain("sid=test-cookie")
  return json({ redirect: f.origin + "/callback?code=auth-code-123&state=" + authState })
}

function passwordRoutes({ onLogin, onCode } = {}) {
  f.route("GET " + JWKS_PATH, () => json(jwksOf()))
  f.route("GET " + AUTH_PATH, (r) => authRedirect(r))
  f.route("POST " + IAM_PATH, (r) => {
    const response = onLogin?.(r)
    return response instanceof Response ? response : iamAccept(r)
  })
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "authorization_code") {
      return onCode ? onCode(r) : json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
    }
    return jsonError("unexpected_grant")
  })
}

function keyRoutes({ existing = "" } = {}) {
  let created = 0
  f.route("GET " + KEYS_PATH, () =>
    json({
      api_keys: existing
        ? [{ id: "k-old", displayname: "magpie", api_key: existing, create_time: "2026-12-01T00:00:00Z" }]
        : [],
      total_count: existing ? 1 : 0,
    }),
  )
  f.route("POST " + KEYS_PATH, () => {
    created++
    return json({ id: "k-new", api_key_plain: "sk-created" })
  })
  f.route("GET /models", () => json({ data: [] }))
  return () => created
}

async function storedAuth(over = {}) {
  return {
    type: "oauth",
    tokenHost: "password",
    accountId: "acct",
    uid: "acct",
    username: "acct",
    password: await sealed(PASSWORD),
    access: await sealed("old-access"),
    refresh: await sealed("old-refresh"),
    expires: Date.now() + 3600e3,
    ...over,
  }
}

function client({ stored, sets = [], logs = [], lock } = {}) {
  const c = {
    app: { log: async ({ body }) => logs.push(body) },
    auth: {
      set: async ({ body }) => {
        sets.push(body)
        if (stored) stored.value = body
      },
    },
  }
  if (lock) c.auth.lock = lock
  return c
}

test("a password sign-in saves the username and sealed password without logging it", async () => {
  f = fakeSenseNova()
  passwordRoutes()
  const logs = []
  const p = await SenseNovaAuthPlugin({ client: client({ logs }) })
  const out = await p.auth.methods[1].authorize({ username: "acct", password: PASSWORD, apiKey: "sk-user" }).callback()
  expect(out.type).toBe("success")
  expect(out.username).toBe("acct")
  expect(await unseal(out.password)).toBe(PASSWORD)
  expect(await unseal(out.apiKey)).toBe("sk-user")
  expect(out.tokenHost).toBe("password")
  expect(JSON.stringify(logs)).not.toContain(PASSWORD)
})

test("a legacy plaintext password is encrypted before automatic sign-in uses it", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  keyRoutes({ existing: "sk-existing" })
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "refresh_token") return jsonError("invalid_grant", "revoked")
    return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
  })
  const sets = []
  const p = await SenseNovaAuthPlugin({ client: client({ sets }) })
  const stored = await storedAuth({ password: PASSWORD })
  const out = await p.auth.refresh(stored)

  expect(logins).toBe(1)
  expect(sets.length).toBe(1)
  expect(isSealed(sets[0].password)).toBe(true)
  expect(sets[0].password).not.toBe(PASSWORD)
  expect(JSON.stringify(sets[0])).not.toContain(PASSWORD)
  expect(await unseal(sets[0].password)).toBe(PASSWORD)
  expect(isSealed(out.password)).toBe(true)
  expect(await unseal(out.password)).toBe(PASSWORD)
})

test("a plaintext password that cannot be encrypted is removed and never signs in", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  f.route("POST " + tokenPath(), () => jsonError("invalid_grant", "revoked"))
  const sets = []
  const logs = []
  const broken = {
    app: { log: async ({ body }) => logs.push(body) },
    auth: {
      set: async ({ body }) => {
        sets.push(body)
        throw new Error("auth storage is read-only")
      },
    },
  }
  const p = await SenseNovaAuthPlugin({ client: broken })
  const stored = await storedAuth({ password: PASSWORD })
  const err = await p.auth.refresh(stored).then(() => null, (e) => e)

  expect(err).toBeInstanceOf(Error)
  expect(err.dead).toBe(true)
  expect(err.signIn).toBe("expired")
  expect(logins).toBe(0)
  expect(sets.some((body) => !Object.hasOwn(body, "password"))).toBe(true)
  expect(
    sets.some(
      (body) =>
        !Object.hasOwn(body, "password") && !Object.hasOwn(body, "access") && !Object.hasOwn(body, "refresh"),
    ),
  ).toBe(true)
  expect(JSON.stringify(sets)).not.toContain(PASSWORD)
  expect(JSON.stringify(logs)).not.toContain(PASSWORD)
  expect(logs.some((entry) => String(entry?.message ?? "").includes("removed the saved password"))).toBe(true)
})

test("an unreadable encrypted password is removed before asking to sign in again", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  f.route("POST " + tokenPath(), () => jsonError("invalid_grant", "revoked"))
  const sets = []
  const p = await SenseNovaAuthPlugin({ client: client({ sets }) })
  const stored = await storedAuth({ password: "aesgcm:v1:truncated" })
  const err = await p.auth.refresh(stored).then(() => null, (e) => e)

  expect(err).toBeInstanceOf(Error)
  expect(err.signIn).toBe("expired")
  expect(logins).toBe(0)
  expect(sets.length).toBe(1)
  expect(Object.hasOwn(sets[0], "password")).toBe(false)
  expect(Object.hasOwn(sets[0], "access")).toBe(false)
  expect(Object.hasOwn(sets[0], "refresh")).toBe(false)
  expect(Object.hasOwn(sets[0], "expires")).toBe(false)
})

test("invalid_grant signs in again once, returns a complete record, and reuses the magpie key", async () => {
  f = fakeSenseNova()
  let logins = 0
  let refreshes = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  const created = keyRoutes({ existing: "sk-existing" })
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "refresh_token") {
      refreshes++
      return jsonError("invalid_grant", "The refresh token was revoked")
    }
    if (r.form?.grant_type === "authorization_code") {
      return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
    }
    return jsonError("unexpected_grant")
  })
  const logs = []
  const p = await SenseNovaAuthPlugin({ client: client({ logs }) })
  const stored = await storedAuth()
  const out = await p.auth.refresh(stored)
  expect(refreshes).toBe(1)
  expect(logins).toBe(1)
  expect(created()).toBe(0)
  expect(await unseal(out.access)).toBe("new-access")
  expect(await unseal(out.refresh)).toBe("new-refresh")
  expect(await unseal(out.password)).toBe(PASSWORD)
  expect(await unseal(out.apiKey)).toBe("sk-existing")
  expect(out.tokenHost).toBe("password")
  expect(out.username).toBe("acct")
  expect(out.accountId).toBe("acct")
  expect(JSON.stringify(logs)).not.toContain(PASSWORD)
  expect(JSON.stringify(logs)).not.toContain("new-access")
  expect(JSON.stringify(logs)).not.toContain("new-refresh")
})

test("concurrent invalid_grant renewals perform one password sign-in", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  keyRoutes({ existing: "sk-existing" })
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "refresh_token") return jsonError("invalid_grant", "revoked")
    return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
  })
  const p = await SenseNovaAuthPlugin({ client: client() })
  const stored = await storedAuth()
  const [a, b] = await Promise.all([p.auth.refresh({ ...stored }), p.auth.refresh({ ...stored })])
  expect(logins).toBe(1)
  expect(await unseal(a.access)).toBe("new-access")
  expect(await unseal(b.access)).toBe("new-access")
})

test("an already renewed credential is used without signing in again (usage recover)", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  f.route("GET " + USAGE_PATH, (r) => {
    const auth = r.headers.get("authorization")
    if (auth === "Bearer old-access") return json({ code: 16 }, 401)
    if (auth === "Bearer their-access") return json({ plan: { name: "P" }, pools: [] })
    return json({ code: 16 }, 401)
  })
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "refresh_token") return jsonError("invalid_grant", "revoked")
    return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
  })
  const stored = await storedAuth()
  const current = { value: stored }
  const sets = []
  const p = await SenseNovaAuthPlugin({ client: client({ sets }) })
  const getAuth = async () => current.value
  const timer = setTimeout(async () => {
    current.value = { ...stored, access: await sealed("their-access"), refresh: await sealed("their-refresh") }
  }, 300)
  try {
    const u = await p.auth.usage(getAuth)
    expect(u.error).toBeUndefined()
    expect(u.plan).toBe("P")
    expect(logins).toBe(0)
  } finally {
    clearTimeout(timer)
  }
})

test("an already renewed credential is used without signing in again (auth.refresh)", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  f.route("POST " + tokenPath(), (r) => {
    expect(r.form?.grant_type).toBe("refresh_token")
    expect(r.form?.refresh_token).toBe("new-refresh")
    return json({ access_token: "newer-access", refresh_token: "newer-refresh", expires_in: 10800 })
  })
  const p = await SenseNovaAuthPlugin({ client: client() })
  const stored = await storedAuth({ refresh: await sealed("new-refresh") })
  const out = await p.auth.refresh(stored)
  expect(logins).toBe(0)
  expect(await unseal(out.access)).toBe("newer-access")
})

test("network errors and non-invalid_grant answers never trigger password sign-in", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  const p = await SenseNovaAuthPlugin({ client: client() })
  const stored = await storedAuth()
  for (const [status, error] of [[500, "server_error"], [400, "invalid_request"]]) {
    f.route("POST " + tokenPath(), () => json({ error }, status))
    const err = await p.auth.refresh(stored).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.dead).toBe(false)
    expect(err.signIn).toBeUndefined()
  }
  // usage recover also leaves the sign-in kept on a non-invalid_grant failure
  f.route("GET " + USAGE_PATH, () => json({ code: 16 }, 401))
  f.route("POST " + tokenPath(), () => json({ error: "server_error" }, 500))
  const u = await p.auth.usage(async () => stored)
  expect(u.error).toBeTruthy()
  expect(u.signIn).toBe("kept")
  expect(logins).toBe(0)
})

test("a failed automatic sign-in stops once and marks the account expired", async () => {
  const cases = [
    {
      name: "locked",
      iam: () => json({ message: "TooManyRequests", details: [{ reason: "accountLocked" }] }, 429),
      expect: "locked or rate-limited",
    },
    {
      name: "rate limited",
      iam: () => json({ message: "TooManyRequests", details: [{ reason: "tooManyRequests" }] }, 429),
      expect: "locked or rate-limited",
    },
    {
      name: "credential",
      iam: () =>
        json(
          { message: "InvalidArgument", details: [{ reason: `invalidAccountOrPassword ${PASSWORD}` }] },
          400,
        ),
      expect: "account or password was refused",
    },
    {
      name: "challenge",
      iam: () => json({ message: "captchaRequired", details: [{ reason: "captchaRequired" }] }, 403),
      expect: "captcha or two-factor",
    },
    {
      name: "no refresh token",
      iam: null,
      code: () => json({ access_token: "new-access", expires_in: 10800 }),
      expect: "refresh_token",
    },
  ]
  for (const c of cases) {
    f?.close()
    f = fakeSenseNova()
    let logins = 0
    let stored = null
    const onLogin = (r) => {
      logins++
      return c.iam ? c.iam(r) : iamAccept(r)
    }
    passwordRoutes({ onLogin, onCode: c.code })
    f.route("POST " + tokenPath(), (r) => {
      if (r.form?.grant_type === "refresh_token") {
        return jsonError("invalid_grant", `revoked ${stored?.refresh ?? ""}`)
      }
      return c.code ? c.code(r) : json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
    })
    const logs = []
    const p = await SenseNovaAuthPlugin({ client: client({ logs }) })
    stored = await storedAuth({ refresh: "old-refresh" })
    const err = await p.auth.refresh(stored).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.dead).toBe(true)
    expect(err.signIn).toBe("expired")
    expect(err.message).toContain(c.expect)
    expect(err.message).not.toContain(PASSWORD)
    expect(err.message).not.toContain("old-refresh")
    expect(JSON.stringify(logs)).not.toContain(PASSWORD)
    expect(logins).toBe(1)
  }
})

test("usage recover also stops on a failed password sign-in with expired", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
      return json({ message: "InvalidArgument", details: [{ reason: "invalidAccountOrPassword" }] }, 400)
    },
  })
  f.route("GET " + USAGE_PATH, () => json({ code: 16 }, 401))
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "refresh_token") return jsonError("invalid_grant", "revoked")
    return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
  })
  const sets = []
  const p = await SenseNovaAuthPlugin({ client: client({ sets }) })
  const stored = await storedAuth({ refresh: "old-refresh" })
  const u = await p.auth.usage(async () => stored)
  expect(u.error).toContain("automatic sign-in failed")
  expect(u.error).toContain("account or password was refused")
  expect(u.error).not.toContain(PASSWORD)
  expect(u.error).not.toContain("old-refresh")
  expect(u.signIn).toBe("expired")
  expect(logins).toBe(1)
  expect(sets.length).toBe(1)
  expect(Object.hasOwn(sets[0], "password")).toBe(false)
  expect(Object.hasOwn(sets[0], "access")).toBe(false)
  expect(Object.hasOwn(sets[0], "refresh")).toBe(false)
})

test("an account without a saved password keeps the sign-in-again behaviour", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  f.route("GET " + USAGE_PATH, () => json({ code: 16 }, 401))
  f.route("POST " + tokenPath(), () => jsonError("invalid_grant", "revoked"))
  const p = await SenseNovaAuthPlugin({ client: client() })
  const stored = await storedAuth()
  delete stored.password
  const err = await p.auth.refresh(stored).then(() => null, (e) => e)
  expect(err).toBeInstanceOf(Error)
  expect(err.dead).toBe(true)
  expect(err.signIn).toBe("expired")
  expect(logins).toBe(0)
  const u = await p.auth.usage(async () => stored)
  expect(u.signIn).toBe("expired")
  expect(u.error).toContain("sign in again")
  expect(logins).toBe(0)
})

test("usage recover signs in again, saves the complete auth record, and reads the pools", async () => {
  f = fakeSenseNova()
  let logins = 0
  passwordRoutes({
    onLogin: () => {
      logins++
    },
  })
  f.route("GET " + USAGE_PATH, (r) => {
    const auth = r.headers.get("authorization")
    if (auth === "Bearer old-access") return json({ code: 16 }, 401)
    if (auth === "Bearer new-access") return json({ plan: { name: "P" }, pools: [] })
    return json({ code: 16 }, 401)
  })
  f.route("POST " + tokenPath(), (r) => {
    if (r.form?.grant_type === "refresh_token") return jsonError("invalid_grant", "revoked")
    return json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 10800 })
  })
  const sets = []
  const stored = await storedAuth({ apiKey: await sealed("sk-custom") })
  const p = await SenseNovaAuthPlugin({ client: client({ sets }) })
  const u = await p.auth.usage(async () => stored)
  expect(u.error).toBeUndefined()
  expect(u.signIn).toBe("renewed")
  expect(u.plan).toBe("P")
  expect(logins).toBe(1)
  expect(sets.length).toBe(1)
  const saved = sets[0]
  expect(saved.type).toBe("oauth")
  expect(saved.tokenHost).toBe("password")
  expect(saved.username).toBe("acct")
  expect(saved.accountId).toBe("acct")
  expect(await unseal(saved.password)).toBe(PASSWORD)
  expect(await unseal(saved.apiKey)).toBe("sk-custom")
  expect(await unseal(saved.access)).toBe("new-access")
  expect(await unseal(saved.refresh)).toBe("new-refresh")
  expect(saved.expires).toBeGreaterThan(Date.now())
})
