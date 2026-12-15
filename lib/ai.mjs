import { seal } from "./dpapi.mjs";
import {
  cleanDetail,
  jwtPayload,
  keyFingerprint,
  normalizeApiKey,
} from "./protocol.mjs";

export const AI_CONSOLE_ORIGIN = "https://platform.sensenova.ai";
export const AI_KEY_NAME = "magpie";
const AI_API_BASE_URL = "https://token.sensenova.ai/v1";
const AI_CLIENT_ID = "nova";
const AI_TOKEN_URL = "https://signin.ms-sc-01.maoshanwangtech.com/oauth2/token";
const AI_TOKEN_HEADERS = {
  "content-type": "application/x-www-form-urlencoded",
  accept: "application/json",
  origin: AI_CONSOLE_ORIGIN,
  referer: `${AI_CONSOLE_ORIGIN}/`,
};

/** The console token the international site accepts; tests point this at a fake. */
export const AI_ENDPOINTS = {
  keys: "https://iam.ms-sc-01.maoshanwangtechapi.com/iam/idp/v1/apiKeys",
  token: AI_TOKEN_URL,
  users: "https://iam.ms-sc-01.maoshanwangtechapi.com/iam/idp/v1/users",
  models: `${AI_API_BASE_URL}/models`,
};

/** A pasted refresh token: the value itself, or the callback response around it. */
export function normalizeRefreshToken(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      const token = parsed?.refresh_token ?? parsed?.refreshToken ?? "";
      if (typeof token === "string" && token.trim()) return token.trim();
    } catch {
      /* the text itself is tried below */
    }
  }
  return normalizeApiKey(text).replace(/\s+/g, "");
}

const textOf = (value) => (typeof value === "string" ? value.trim() : "");

/** The account fields the console token carries before the profile is read. */
function aiIdentity(tokens) {
  const claims = jwtPayload(tokens?.access_token) ?? {};
  const id = jwtPayload(tokens?.id_token) ?? {};
  const nested = id?.id_token ?? {};
  return {
    userId: textOf(claims?.ext?.user_id) || textOf(claims?.user_id) || textOf(claims?.sub),
    username:
      textOf(claims?.ext?.username) ||
      textOf(claims?.username) ||
      textOf(nested?.username) ||
      textOf(id?.username) ||
      textOf(claims?.preferred_username),
    email: textOf(claims?.ext?.email) || textOf(claims?.email) || textOf(nested?.email) || textOf(id?.email),
  };
}

function tokenFailure(message, { status = 0, code = "" } = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.invalidGrant = code === "invalid_grant";
  return error;
}

/**
 * Exchange a console refresh token for a new access token. The international
 * Hydra issues refresh tokens to the `nova` client for offline scopes.
 */
export async function refreshAIConsoleToken(refreshToken, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(AI_ENDPOINTS.token, {
      method: "POST",
      headers: AI_TOKEN_HEADERS,
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: AI_CLIENT_ID,
        refresh_token: refreshToken,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw tokenFailure(`token endpoint: ${cleanDetail(e?.message ?? e)}`);
  }
  const text = await response.text().catch(() => "");
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* a non-JSON body is handled by its status */
  }
  if (!response.ok || body?.error) {
    const code = typeof body?.error === "string" ? body.error : "";
    const detail = cleanDetail(body?.error_description || text.slice(0, 200).trim() || `HTTP ${response.status}`);
    throw tokenFailure(`token endpoint: ${detail}`, { status: response.status, code });
  }
  if (!body?.access_token) throw tokenFailure("token endpoint returned no access_token", { status: response.status });
  return body;
}

/** Read the console account's username and email; the console's own page uses this endpoint. */
export async function fetchAIAccountInfo(accessToken, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const { userId } = aiIdentity({ access_token: accessToken });
  if (!userId) throw new Error("the console token names no user");
  let response;
  try {
    response = await fetchImpl(`${AI_ENDPOINTS.users}/${encodeURIComponent(userId)}:novaCurrentUser`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-User-Id": userId,
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`account profile: ${cleanDetail(e?.message ?? e)}`);
  }
  if (!response.ok) throw new Error(`account profile: HTTP ${response.status}`);
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== "object") throw new Error("account profile returned non-JSON");
  return body;
}

/** Sign in with a refresh token captured once from the console's login response. */
export async function authorizeAIRefreshToken(value, { fetchImpl = fetch, log } = {}) {
  const refreshToken = normalizeRefreshToken(value);
  if (!refreshToken) {
    return { type: "failed", error: "Paste the refresh token from the console callback response." };
  }
  let tokens;
  try {
    tokens = await refreshAIConsoleToken(refreshToken, { fetchImpl });
  } catch (e) {
    if (e?.invalidGrant) {
      return {
        type: "failed",
        error: "SenseNova AI refused that refresh token; capture a fresh one from the console's login response.",
      };
    }
    return { type: "failed", error: cleanDetail(e?.message ?? e) };
  }
  try {
    const key = await ensureAIApiKey(tokens.access_token, { fetchImpl, log });
    const claims = aiIdentity(tokens);
    let profile = {};
    try {
      profile = await fetchAIAccountInfo(tokens.access_token, { fetchImpl });
    } catch (e) {
      log?.("info", `sensenova-ai: could not read the account profile (${cleanDetail(e?.message ?? e)})`);
    }
    const email = textOf(profile?.email) || claims.email;
    const username = textOf(profile?.username) || claims.username;
    const sealedAccess = await seal(tokens.access_token, { log });
    const sealedRefresh = await seal(tokens.refresh_token || refreshToken, { log });
    return {
      type: "success",
      key: await seal(key, { log }),
      access: sealedAccess,
      metadata: {
        email: email || `key:${keyFingerprint(key)}`,
        ...(username ? { username } : {}),
        accessToken: sealedAccess,
        refreshToken: sealedRefresh,
      },
    };
  } catch (e) {
    return { type: "failed", error: cleanDetail(e?.message ?? e) };
  }
}

/**
 * List the account's API keys with a console session token. The international
 * IAM pages with page_token / next_page_token and reports the keys in api_keys.
 */
export async function listAIApiKeys(accessToken, { fetchImpl = fetch } = {}) {
  const keys = [];
  let pageToken = "";
  for (let page = 0; page < 20; page++) {
    const url = new URL(AI_ENDPOINTS.keys);
    url.searchParams.set("page_size", "50");
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${accessToken}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`SenseNova AI could not list API keys (HTTP ${response.status})`);
    const payload = await response.json();
    if (Array.isArray(payload?.api_keys)) keys.push(...payload.api_keys);
    pageToken = String(payload?.next_page_token ?? "");
    if (!pageToken) break;
  }
  return keys;
}

const at = (value) => {
  const n = Date.parse(String(value ?? ""));
  return Number.isFinite(n) ? n : 0;
};

/**
 * Whether the vendor still accepts an existing key. 401/403 means the key was
 * revoked; any other failure says nothing about the key, so the caller treats
 * it as unverified and creates a fresh one instead of blocking sign-in.
 */
async function probeAIApiKey(apiKey, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(AI_ENDPOINTS.models, {
      headers: { Authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { state: "unknown", detail: cleanDetail(e?.message ?? e) };
  }
  if (response.status === 401 || response.status === 403) {
    return { state: "revoked", status: response.status };
  }
  if (!response.ok) return { state: "unknown", detail: `HTTP ${response.status}` };
  return { state: "usable" };
}

/**
 * The account's usable `magpie` key, or a newly created one. The list returns
 * the plaintext keys, so a working key survives another sign-in instead of
 * filling the account with a new magpie key each time. A key the vendor
 * refuses is skipped, and a key that cannot be checked is replaced, so a
 * console-revoked key never turns into a silent 401 on every model request.
 */
export async function ensureAIApiKey(accessToken, { fetchImpl = fetch, log } = {}) {
  const keys = await listAIApiKeys(accessToken, { fetchImpl });
  const existing = keys
    .filter((key) => key && key.displayname === AI_KEY_NAME && typeof key.api_key === "string" && key.api_key)
    .sort((a, b) => at(b.create_time) - at(a.create_time));
  for (const key of existing) {
    const probe = await probeAIApiKey(key.api_key, { fetchImpl });
    if (probe.state === "usable") return key.api_key;
    if (probe.state === "revoked") {
      log?.("info", `sensenova-ai: skipping a revoked magpie API key (HTTP ${probe.status})`);
      continue;
    }
    log?.("warn", `sensenova-ai: a magpie API key could not be checked (${probe.detail}); creating a new one`);
    break;
  }
  return createAIApiKey(accessToken, { fetchImpl });
}

/**
 * Create the `magpie` API key with a console session token. The international
 * IAM shows the plaintext key only once, in this response.
 */
export async function createAIApiKey(accessToken, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(AI_ENDPOINTS.keys, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ displayname: AI_KEY_NAME }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`SenseNova AI could not create an API key (HTTP ${response.status})`);
  const payload = await response.json();
  const key = String(payload?.api_key_plain ?? "").trim() || String(payload?.api_key ?? "").trim();
  if (!/^sk-[A-Za-z0-9_-]+$/.test(key)) throw new Error("SenseNova AI did not return a usable API key");
  return key;
}
