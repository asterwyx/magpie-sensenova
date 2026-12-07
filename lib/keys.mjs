/**
 * Token Plan API keys: naming, reuse, creation and the 20-key guard.
 *
 * Keys created here are named `magpie`: one account reuses its newest working
 * key instead of filling the list with a new key on every sign-in.
 */

import {
  createApiKey,
  createdApiKey,
  deleteApiKey,
  listApiKeys,
  probeApiKey,
} from "./protocol.mjs";

export const KEY_LIMIT = 20;
export const KEY_NAME = "magpie";

const at = (value) => {
  const n = Date.parse(String(value ?? ""));
  return Number.isFinite(n) ? n : 0;
};

/** New-key validation: the gateway needs 3–10s before a new key answers. */
export async function probeWithRetry(apiKey, baseURL, log) {
  const delays = [0, 1500, 3000, 4500, 6000];
  let last = null;
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
    try {
      return await probeApiKey(apiKey, baseURL);
    } catch (e) {
      last = e;
      if (e?.status !== 401 && e?.status !== 403) throw e;
      log?.("info", `sensenova: the new key is still taking effect (try ${i + 1}, HTTP ${e.status})`);
    }
  }
  throw last;
}

/** How many keys the account has, counting the array if total_count is absent. */
export async function keyCount(access) {
  let listed;
  try {
    listed = await listApiKeys(access, { pageSize: 20 });
  } catch {
    // A new account's key list can answer 404 before its first key exists;
    // treating that as zero lets creation proceed instead of blocking sign-in.
    return 0;
  }
  const count = (listed?.api_keys ?? []).filter((k) => k && k.id).length;
  return Math.max(Number(listed?.total_count ?? listed?.total_size ?? 0) || 0, count);
}

/**
 * An existing `magpie` key this account can reuse: the newest one whose
 * plaintext the list returned and which the vendor still accepts.
 */
export async function findReusableKey(access, baseURL) {
  let listed;
  try {
    listed = await listApiKeys(access, { pageSize: 20 });
  } catch {
    return "";
  }
  const rows = (listed?.api_keys ?? []).filter((k) => k && k.id && typeof k.api_key === "string" && k.api_key);
  const ours = rows
    .filter((k) => String(k.displayname ?? "") === KEY_NAME)
    .sort((a, b) => at(b.create_time) - at(a.create_time));
  for (const k of ours) {
    try {
      if (await probeApiKey(k.api_key, baseURL)) return k.api_key;
    } catch (e) {
      if (e?.status !== 401 && e?.status !== 403) return "";
    }
  }
  return "";
}

/** Delete a key this sign-in created when it could not be validated. */
export async function cleanupKey(access, created, log) {
  try {
    // Without an id, a `magpie` key cannot be told apart from the account's
    // other keys with the same name: leave it rather than delete the wrong one.
    if (created?.id) await deleteApiKey(access, created.id);
  } catch (e) {
    log?.("warn", `sensenova: could not clean up the failed key (${e?.message ?? e})`);
  }
}

/**
 * Prune this account's old `magpie` keys only.
 *
 * freeSlots = 0: keep the newest two.
 * freeSlots > 0: free that many slots for a new key, oldest first.
 * The key in use (by its last 4) and the key just created never go; keys with
 * another name or whose create_time cannot be parsed are never deleted.
 */
export async function pruneKeys(access, { freshId = "", activeSuffix = "", freeSlots = 0, log } = {}) {
  let deleted = 0;
  try {
    const listed = await listApiKeys(access, { pageSize: 20 });
    const rows = (listed?.api_keys ?? []).filter((k) => k && k.id);
    const ours = rows
      .filter((k) => String(k.displayname ?? "") === KEY_NAME)
      .sort((a, b) => at(b.create_time) - at(a.create_time));
    if (!ours.length) return 0;

    const protectedIds = new Set();
    if (freshId) protectedIds.add(freshId);
    if (activeSuffix) {
      for (const k of rows) {
        if (String(k.api_key ?? "").endsWith(activeSuffix)) protectedIds.add(k.id);
      }
    }

    const keep = new Set([...ours.slice(0, 2).map((k) => k.id), ...protectedIds]);
    const candidates = ours
      .filter((k) => !protectedIds.has(k.id) && at(k.create_time) > 0)
      .sort((a, b) => at(a.create_time) - at(b.create_time));
    for (const k of candidates) {
      if (freeSlots > 0 ? deleted >= freeSlots : keep.has(k.id)) continue;
      await deleteApiKey(access, k.id)
        .then(() => {
          deleted += 1;
        })
        .catch((e) => log?.("warn", `sensenova: pruning a key failed (${e?.message ?? e})`));
    }
    const skipped = ours.filter((k) => !protectedIds.has(k.id) && at(k.create_time) <= 0);
    if (skipped.length) {
      log?.("warn", `sensenova: skipped ${skipped.length} key(s) whose create_time cannot be parsed`);
    }
  } catch (e) {
    log?.("warn", `sensenova: key pruning skipped (${e?.message ?? e})`);
  }
  return deleted;
}

/**
 * Reuse a valid key, or create one (with the 20-key guard and optional prune).
 * Throws {code:"key_limit"} when the account is full and pruning cannot help.
 */
export async function ensureKey(access, { baseURL, prune = false, log } = {}) {
  const reused = await findReusableKey(access, baseURL);
  if (reused) return reused;

  const total = await keyCount(access);
  if (total >= KEY_LIMIT) {
    const err = new Error(
      `this account already has ${total} API keys (the limit is ${KEY_LIMIT}). ` +
        `Delete one in the console's API Keys page, then sign in again; ` +
        `the plugin never deletes a key before it knows which one is yours.`,
    );
    err.code = "key_limit";
    throw err;
  }

  const created = await createApiKey(access, KEY_NAME);
  const apiKey = createdApiKey(created);
  if (!apiKey) {
    await cleanupKey(access, created, log);
    throw new Error("the console created a key but did not return it; use an API key instead");
  }
  try {
    await probeWithRetry(apiKey, baseURL, log);
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) {
      await cleanupKey(access, created, log);
      throw new Error(`the new API key was refused (HTTP ${e.status}); use an API key instead`);
    }
    log?.("warn", `sensenova: the new key's check did not finish (${e?.message ?? e})`);
  }
  if (prune) await pruneKeys(access, { freshId: created?.id, activeSuffix: apiKey.slice(-4), log });
  return apiKey;
}
