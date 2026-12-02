import { seal } from "./dpapi.mjs";
import { keyNameFor } from "./keys.mjs";
import {
  cleanDetail,
  fetchPoolUsage,
  jwtPayload,
  keyFingerprint,
  normalizeApiKey,
} from "./protocol.mjs";

export const AI_CONSOLE_ORIGIN = "https://platform.sensenova.ai";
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
};

/** Trim a pasted console token: spaces, a stray `Bearer `, wrapping quotes. */
export function normalizeConsoleToken(value) {
  return normalizeApiKey(value).replace(/\s+/g, "");
}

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
    const key = await createAIApiKey(tokens.access_token, { fetchImpl });
    const sealedAccess = await seal(tokens.access_token, { log });
    const sealedRefresh = await seal(tokens.refresh_token || refreshToken, { log });
    return {
      type: "success",
      key: await seal(key, { log }),
      access: sealedAccess,
      metadata: {
        email: `key:${keyFingerprint(key)}`,
        accessToken: sealedAccess,
        refreshToken: sealedRefresh,
      },
    };
  } catch (e) {
    return { type: "failed", error: cleanDetail(e?.message ?? e) };
  }
}

/**
 * Create a magpie-* API key with a console session token. The international
 * IAM shows the plaintext key only once, in this response.
 */
export async function createAIApiKey(accessToken, { fetchImpl = fetch } = {}) {
  const claims = jwtPayload(accessToken);
  const displayname = keyNameFor(claims?.ext?.user_id || claims?.sub);
  const response = await fetchImpl(AI_ENDPOINTS.keys, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ displayname }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`SenseNova AI could not create an API key (HTTP ${response.status})`);
  const payload = await response.json();
  const key = String(payload?.api_key_plain ?? "").trim() || String(payload?.api_key ?? "").trim();
  if (!/^sk-[A-Za-z0-9_-]+$/.test(key)) throw new Error("SenseNova AI did not return a usable API key");
  return key;
}

/**
 * Sign in remotely with a console token copied from the user's own browser.
 * magpie's plugin host keeps an "api" account's `metadata` but drops its
 * top-level `access`, so the sealed token lives in metadata.
 */
export async function authorizeAIConsoleToken(
  value,
  { consoleOrigin = AI_CONSOLE_ORIGIN, fetchImpl = fetch, log } = {},
) {
  const accessToken = normalizeConsoleToken(value);
  if (!accessToken) {
    return { type: "failed", error: "Paste the SenseNova AI console access token." };
  }
  if (!jwtPayload(accessToken)) {
    return {
      type: "failed",
      error: "That is not a console access token; copy the access_token value from platform.sensenova.ai's browser storage.",
    };
  }
  let refused = false;
  try {
    await fetchPoolUsage(accessToken, { origin: consoleOrigin });
  } catch (e) {
    refused = e?.status === 401 || e?.status === 403;
    if (!refused) log?.("warn", `sensenova-ai: the credit check did not finish (${cleanDetail(e?.message ?? e)})`);
  }
  if (refused) {
    return {
      type: "failed",
      error: "SenseNova AI refused that console token; sign in again and paste a fresh one.",
    };
  }
  try {
    const key = await createAIApiKey(accessToken, { fetchImpl });
    const sealedAccess = await seal(accessToken, { log });
    return {
      type: "success",
      key: await seal(key, { log }),
      access: sealedAccess,
      metadata: { email: `key:${keyFingerprint(key)}`, accessToken: sealedAccess },
    };
  } catch (e) {
    return { type: "failed", error: cleanDetail(e?.message ?? e) };
  }
}

export async function completeAISignIn(session, { log, fetchImpl = fetch } = {}) {
  try {
    const accessToken = await session.result;
    if (!accessToken) throw new Error("The international console did not return a login session");
    const key = await createAIApiKey(accessToken, { fetchImpl });
    const sealedAccess = await seal(accessToken, { log });
    return {
      type: "success",
      key: await seal(key, { log }),
      access: sealedAccess,
      metadata: { email: `key:${keyFingerprint(key)}`, accessToken: sealedAccess },
    };
  } catch (error) {
    return { type: "failed", error: cleanDetail(error?.message ?? error) };
  } finally {
    await session.close();
  }
}
