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

/** The console token the international site accepts; tests point this at a fake. */
export const AI_ENDPOINTS = {
  keys: "https://iam.ms-sc-01.maoshanwangtechapi.com/iam/idp/v1/apiKeys",
};

/** Trim a pasted console token: spaces, a stray `Bearer `, wrapping quotes. */
export function normalizeConsoleToken(value) {
  return normalizeApiKey(value).replace(/\s+/g, "");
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
