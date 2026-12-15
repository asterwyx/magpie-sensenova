/**
 * SenseNova (SenseTime 日日新) Token Plan for OpenCode and magpie.
 *
 * One account has two credentials: a console OAuth token pair that reads the
 * credit pools, and a Token Plan API key that serves the plan's models.
 *
 * The browser method creates the API key on the account (and may reuse one
 * this machine made earlier); the password method keeps the console's own
 * OIDC walk as a headless fallback; the API-key method serves models without
 * a console sign-in. The provider id is the upstream package's id, so an
 * existing account keeps its models and groups.
 */

import {
  AI_CONSOLE_ORIGIN,
  authorizeAIRefreshToken,
  normalizeRefreshToken,
  refreshAIConsoleToken,
} from "./lib/ai.mjs";
import { browserCandidates, startLoginCapture } from "./lib/browser.mjs";
import { seal, unseal } from "./lib/dpapi.mjs";
import { ensureKey } from "./lib/keys.mjs";
import { createPkce } from "./lib/pkce.mjs";
import { passwordLogin, walkInternals } from "./lib/password.mjs";
import {
  ENDPOINTS,
  buildAuthorizeUrl,
  cleanDetail,
  exchangeCode,
  fetchPoolUsage,
  identityFromTokens,
  keyFingerprint,
  normalizeApiKey,
  probeApiKey,
  refreshPasswordTokens,
  refreshTokens,
} from "./lib/protocol.mjs";
import { poolsOf, toUsage, usageOf } from "./lib/quota.mjs";
import {
  FALLBACK_MODELS,
  catalogModels,
  chatModels,
  createCatalog,
  createModelEfforts,
  fellBack,
  filterByPlan,
  modelOf,
  toConfigModel,
} from "./lib/models.mjs";

const PROVIDER_ID = "sensenova-token-plan";
const AI_PROVIDER_ID = "sensenova-ai";
const AI_BASE_URL = "https://token.sensenova.ai/v1";
const EARLY_MS = 10 * 60 * 1000;
const NPM = "@ai-sdk/openai-compatible";
const DEFAULT_QUOTA_TTL_MS = 60_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 8 * 60 * 1000;
const FALLBACK_TOKEN_LIFETIME_MS = 3 * 3600 * 1000;

const PROTOCOLS = {
  chat: { npm: NPM, video: true },
  anthropic: { npm: "@ai-sdk/anthropic", video: false },
  responses: { npm: "@ai-sdk/openai", video: false },
};

// The models the official docs list for the Responses API: 6.9 Flash and
// Flash Lite on the international site, and 6.9 Flash, Flash Lite, DeepSeek
// Flash and Kimi K3 on the mainland site. Every other chat model is Chat
// Completions / Messages only.
const RESPONSES_MODELS = {
  [PROVIDER_ID]: new Set(["sensenova-6.9-flash", "sensenova-6.8-flash-lite", "deepseek-flash", "kimi-k3"]),
  [AI_PROVIDER_ID]: new Set(["sensenova-6.9-flash", "sensenova-6.8-flash-lite"]),
};

const PROTOCOL_ORDER = ["chat", "responses", "anthropic"];

/**
 * The APIs one model is served on, the preferred one first. Chat and
 * Anthropic's Messages API are the chat models' own; Responses only where
 * its docs name the model.
 */
const wireFor = (providerID, id, options, { chat = true } = {}) => {
  const requested = Object.hasOwn(PROTOCOLS, options?.protocol) ? options.protocol : "chat";
  const available = chat
    ? PROTOCOL_ORDER.filter((protocol) => protocol !== "responses" || RESPONSES_MODELS[providerID]?.has(id))
    : [];
  const protocol = available.includes(requested) ? requested : "chat";
  return {
    ...PROTOCOLS[protocol],
    protocol,
    npm: PROTOCOLS[protocol].npm,
    also: available.filter((other) => other !== protocol).map((other) => PROTOCOLS[other].npm),
  };
};

const lifetimeOf = (expiresIn) =>
  Number.isFinite(Number(expiresIn)) && Number(expiresIn) > 0
    ? Number(expiresIn) * 1000
    : FALLBACK_TOKEN_LIFETIME_MS;

/**
 * A provider option: the host's value when it has one, else the fallback.
 * magpie fills the option's default before the plugin reads it; outside
 * magpie (OpenCode) there is no host value, so the fallback decides.
 */
export function optionEnabled(magpie, options, key, fallback = false) {
  try {
    const value = magpie?.option?.(PROVIDER_ID, key);
    if (typeof value === "boolean") return value;
  } catch {
    /* older host */
  }
  return typeof options?.[key] === "boolean" ? options[key] : fallback;
}

/** The browser method needs a Chromium and, on Linux, a display. */
function browserAvailable(browserPath) {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  try {
    return browserCandidates(browserPath).length > 0;
  } catch {
    return false;
  }
}

const providerBaseURL = (value, fallback) =>
  typeof value === "string" && value.trim() ? value.trim().replace(/\/+$/, "") : fallback;

const logger = (client, providerID) => (level, message) => {
  try {
    client?.app?.log?.({ body: { service: providerID, level, message: cleanDetail(message) } });
  } catch {
    /* logging is best effort */
  }
};

async function apiKeyOf(auth) {
  if (!auth) return "";
  const raw = auth.type === "api" ? (auth.key ?? "") : (auth.apiKey ?? "");
  if (!raw) return "";
  if (String(raw).startsWith("dpapi:")) return unseal(raw);
  return normalizeApiKey(raw);
}

function apiKeyMethod({ label, message, baseURL, log, requireCatalog = false }) {
  return {
    type: "api",
    label,
    keyless: true,
    prompts: [
      {
        type: "password",
        key: "apiKey",
        message,
        placeholder: "sk-...",
        validate: (v) => (normalizeApiKey(v) ? undefined : "API key is required"),
      },
    ],
    authorize(inputs) {
      return authorizeApiKey(inputs?.apiKey, { baseURL, log, requireCatalog });
    },
  };
}

async function authorizeApiKey(input, { baseURL, log, requireCatalog = false }) {
  const apiKey = normalizeApiKey(input);
  if (!apiKey) return { type: "failed", error: "API key is required" };
  if (requireCatalog && !/^sk-[A-Za-z0-9_-]+$/.test(apiKey)) {
    return { type: "failed", error: "Paste the API key starting with sk- from the SenseNova AI console." };
  }
  const unavailable = { type: "failed", error: "Could not verify the SenseNova AI API key; try again." };
  try {
    if (!(await probeApiKey(apiKey, baseURL, { requireCatalog })) && requireCatalog) return unavailable;
  } catch (e) {
    if (e?.status === 401 || e?.status === 403) return { type: "failed", error: cleanDetail(e?.message ?? e) };
    if (requireCatalog) return unavailable;
    log("warn", `sensenova: API key probe did not finish (${e?.message ?? e})`);
  }
  return {
    type: "success",
    key: await seal(apiKey, { log }),
    metadata: { apiKey: undefined, email: `key:${keyFingerprint(apiKey)}` },
  };
}

export async function SenseNovaAIAuthPlugin({ client } = {}, options = {}) {
  const baseURL = providerBaseURL(options.baseURL, AI_BASE_URL);
  const consoleOrigin = providerBaseURL(options.consoleOrigin, AI_CONSOLE_ORIGIN);
  const log = logger(client, AI_PROVIDER_ID);
  const catalog = createCatalog({ baseURL });
  const modelEfforts = createModelEfforts();
  const accountNameOf = (auth) => auth?.username || auth?.accountId || auth?.metadata?.username || "";
  const quotaTtlMs =
    Number.isFinite(Number(options.quotaTtlMs)) && Number(options.quotaTtlMs) > 0
      ? Number(options.quotaTtlMs)
      : DEFAULT_QUOTA_TTL_MS;
  const quotaCache = new Map(); // console origin + sealed access -> { at, value }

  const saveAuth = async (body) => {
    if (typeof client?.auth?.set !== "function") return false;
    try {
      await client.auth.set({ path: { id: AI_PROVIDER_ID }, body });
      return true;
    } catch {
      return false;
    }
  };

  /** Renew the console access token and read the pools with it. */
  const renewedUsage = async (auth, refreshToken) => {
    try {
      const tokens = await refreshAIConsoleToken(refreshToken);
      if (!tokens?.access_token) throw new Error("refresh returned no access token");
      const nextAccess = await seal(tokens.access_token, { log });
      const nextRefresh = await seal(tokens.refresh_token || refreshToken, { log });
      const next = {
        ...auth,
        access: nextAccess,
        metadata: { ...(auth.metadata ?? {}), accessToken: nextAccess, refreshToken: nextRefresh },
      };
      if (!(await saveAuth(next))) {
        return {
          error: "The console session was renewed, but the new tokens could not be saved; sign in again.",
          signIn: "kept",
        };
      }
      const value = toUsage(await fetchPoolUsage(tokens.access_token, { origin: consoleOrigin }), {
        username: accountNameOf(auth),
      });
      const result = {
        ...value,
        user: accountNameOf(auth) || value.user || AI_PROVIDER_ID,
        signIn: "renewed",
      };
      quotaCache.set(`${consoleOrigin}\n${nextAccess}`, { at: Date.now(), value: result });
      if (quotaCache.size > 8) quotaCache.clear();
      return result;
    } catch (e) {
      if (e?.invalidGrant) {
        return {
          error: "The SenseNova AI console refresh token was revoked or expired; capture a fresh one with Refresh token.",
          signIn: "expired",
        };
      }
      return { error: cleanDetail(e?.message ?? e), signIn: "kept" };
    }
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      const provider = (cfg.provider[AI_PROVIDER_ID] ??= {});
      provider.name ??= "SenseNova AI";
      provider.npm ??= NPM;
      provider.api ??= baseURL;
      provider.models ??= {};
    },
    provider: {
      id: AI_PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const declared = provider?.models ?? {};
        if (!auth) return declared;
        if (auth.type !== "api") return {};
        try {
          const apiKey = await apiKeyOf(auth);
          if (!apiKey) return {};
          const [models, efforts] = await Promise.all([catalog.load(apiKey), modelEfforts.load()]);
          if (!models.length) {
            log("warn", "sensenova-ai: the live catalogue came back empty; listing no models");
            return {};
          }
          const chat = models.filter((m) => m.outputModalities.includes("text"));
          if (!chat.length) {
            log("warn", "sensenova-ai: the live catalogue lists no text-output models; listing no models");
            return {};
          }
          return Object.fromEntries(
            chat.map((m) => [
              m.id,
              modelOf(
                {
                  id: m.id,
                  name: m.name,
                  context: m.contextLength,
                  output: m.maxCompletionTokens,
                  input_modalities: m.inputModalities,
                  output_modalities: m.outputModalities,
                  supported_features: m.supportsTools ? ["tools"] : [],
                  reasoning: m.reasoning,
                  efforts: m.efforts,
                  effortLevels: efforts.get(m.id),
                },
                wireFor(AI_PROVIDER_ID, m.id, options),
              ),
            ]),
          );
        } catch (e) {
          if (e?.status === 401 || e?.status === 403) {
            log("warn", `sensenova-ai: the API key was refused (HTTP ${e.status}); listing no models`);
            return {};
          }
          log("warn", `sensenova-ai: keeping the declared models (${e?.message ?? e})`);
          return fellBack(declared);
        }
      },
    },
    auth: {
      provider: AI_PROVIDER_ID,
      methods: [
        {
          type: "api",
          label: "Refresh token",
          keyless: true,
          prompts: [
            {
              type: "password",
              key: "refreshToken",
              message:
                "SenseNova AI console refresh token (one-time: open platform.sensenova.ai/login with DevTools > Network and Preserve log on, sign out first, then sign in with GitHub/Google; open the POST to iam.ms-sc-01.maoshanwangtechapi.com/iam/authn/v1/auth/nova/callback and paste its refresh_token, or the whole JSON response)",
              placeholder: "refresh token or callback JSON",
              validate: (v) => (normalizeRefreshToken(v) ? undefined : "paste the refresh_token from the console callback response"),
            },
          ],
          authorize(inputs) {
            return authorizeAIRefreshToken(inputs?.refreshToken, { log });
          },
        },
        apiKeyMethod({
          label: "API key",
          message: "SenseNova AI API key (platform.sensenova.ai → API Keys)",
          baseURL,
          log,
          requireCatalog: true,
        }),
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return {};
        const apiKey = await apiKeyOf(auth);
        return apiKey ? { baseURL, apiKey } : {};
      },
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return { error: "Not signed in." };
        const sealedAccess = auth.access || auth.metadata?.accessToken || "";
        const sealedRefresh = auth.metadata?.refreshToken || "";
        const refreshToken = async () => {
          if (!sealedRefresh) return "";
          try {
            return await unseal(sealedRefresh);
          } catch (e) {
            return "";
          }
        };
        if (!sealedAccess) {
          const token = await refreshToken();
          if (token) return renewedUsage(auth, token);
          return {
            error: `SenseNova AI API keys cannot read the balance. Sign in again with Refresh token to show credits here, or check your points in the console: ${consoleOrigin}/console`,
            signIn: "kept",
          };
        }
        const cacheKey = `${consoleOrigin}\n${sealedAccess}`;
        const hit = quotaCache.get(cacheKey);
        if (hit && Date.now() - hit.at < quotaTtlMs) return hit.value;
        let access = "";
        try {
          access = await unseal(sealedAccess);
        } catch (e) {
          return { error: cleanDetail(e?.message ?? e), signIn: "expired" };
        }
        try {
          const value = toUsage(await fetchPoolUsage(access, { origin: consoleOrigin }), {
            username: accountNameOf(auth),
          });
          const result = { ...value, user: accountNameOf(auth) || value.user || AI_PROVIDER_ID };
          quotaCache.set(cacheKey, { at: Date.now(), value: result });
          if (quotaCache.size > 8) quotaCache.clear();
          return result;
        } catch (e) {
          if (e?.status === 401 || e?.status === 403) {
            // A refused token may be one the host already renewed; look before
            // spending the single-use refresh token.
            const now = await getAuth();
            if (now?.access && now.access !== sealedAccess) {
              try {
                const value = toUsage(await fetchPoolUsage(await unseal(now.access), { origin: consoleOrigin }), {
                  username: accountNameOf(now),
                });
                const result = {
                  ...value,
                  user: accountNameOf(now) || value.user || AI_PROVIDER_ID,
                  signIn: "renewed",
                };
                quotaCache.set(`${consoleOrigin}\n${now.access}`, { at: Date.now(), value: result });
                if (quotaCache.size > 8) quotaCache.clear();
                return result;
              } catch (e2) {
                return { error: cleanDetail(e2?.message ?? e2), signIn: "kept" };
              }
            }
            const token = await refreshToken();
            if (token) return renewedUsage(auth, token);
            return {
              error: "The SenseNova AI console session has expired; sign in again with Refresh token to read credits.",
              signIn: "expired",
            };
          }
          return { error: cleanDetail(e?.message ?? e), signIn: "kept" };
        }
      },
    },
  };
}

/**
 * A refused password sign-in: keep the platform's detail, but tell the user
 * whether retrying can help (locked / rate-limited) or the credentials are wrong.
 */
function passwordSignInError(error) {
  const detail = cleanDetail(error?.message ?? error);
  if (error?.kind === "retryable") {
    return `the account is locked or rate-limited; wait a moment and try again (${detail})`;
  }
  if (error?.kind === "credential") {
    return `the account or password was refused; check them and try again (${detail})`;
  }
  return detail;
}

export async function SenseNovaAuthPlugin({ client, magpie } = {}, options = {}) {
  const baseURL = providerBaseURL(options.baseURL, ENDPOINTS.api);
  const browserPath = typeof options.browser === "string" && options.browser.trim() ? options.browser.trim() : undefined;
  const quotaTtlMs =
    Number.isFinite(Number(options.quotaTtlMs)) && Number(options.quotaTtlMs) > 0
      ? Number(options.quotaTtlMs)
      : DEFAULT_QUOTA_TTL_MS;
  const loginTimeoutMs =
    Number.isFinite(Number(options.loginTimeoutMs)) && Number(options.loginTimeoutMs) > 0
      ? Number(options.loginTimeoutMs)
      : DEFAULT_LOGIN_TIMEOUT_MS;
  // Image-only models are for magpie's Drawers; OpenCode's provider catalogue
  // stays a chat provider (the upstream convention).
  const hostIsMagpie = Boolean(magpie);

  const catalog = createCatalog({ baseURL });
  const modelEfforts = createModelEfforts();
  const quotaCache = new Map(); // sealed access -> { at, value }
  const planCache = new Map(); // sealed access -> { at, ids }

  const log = logger(client, PROVIDER_ID);

  const pruneOn = () => optionEnabled(magpie, options, "prune_old_keys", false);
  const createKeyOn = () => optionEnabled(magpie, options, "create_key", true);

  const refreshTokensFor = (auth, refreshToken) =>
    auth?.tokenHost === "browser" ? refreshTokens(refreshToken) : refreshPasswordTokens(refreshToken);

  const save = async (body) => {
    if (typeof client?.auth?.set !== "function") return false;
    try {
      await client.auth.set({ path: { id: PROVIDER_ID }, body });
      return true;
    } catch {
      return false;
    }
  };

  const bootModels = () =>
    Object.fromEntries(
      chatModels(FALLBACK_MODELS).map((m) => [m.id, toConfigModel(m, wireFor(PROVIDER_ID, m.id, options))]),
    );

  const declareModels = () =>
    Object.fromEntries(
      catalogModels(catalog.peek() ?? FALLBACK_MODELS, { images: hostIsMagpie }).map((m) => [
        m.id,
        toConfigModel(
          m,
          wireFor(PROVIDER_ID, m.id, options, { chat: (m.outputModalities ?? ["text"]).includes("text") }),
        ),
      ]),
    );

  /** The ids the account's plan covers, or null when the read says nothing. */
  const planIds = async (auth) => {
    const sealed = auth?.access ?? "";
    if (!sealed) return null;
    const cached = planCache.get(sealed);
    if (cached && Date.now() - cached.at < quotaTtlMs) return cached.ids;
    let access;
    try {
      access = await unseal(sealed);
    } catch {
      return null;
    }
    try {
      const raw = await fetchPoolUsage(access);
      if (!Array.isArray(raw?.data?.pools) && !Array.isArray(raw?.pools)) {
        // not the console's shape: the read failed, the plan says nothing
        return null;
      }
      const ids = new Set(
        poolsOf(raw)
          .flatMap((p) => (Array.isArray(p?.model_ids) ? p.model_ids : []))
          .filter((x) => typeof x === "string" && x),
      );
      planCache.set(sealed, { at: Date.now(), ids });
      if (planCache.size > 8) planCache.clear();
      return ids;
    } catch {
      return null;
    }
  };

  /** The usage card, with a 401/403 recovery that only spends a refresh token once. */
  const readUsage = async (getAuth, auth) => {
    const sealed = auth?.access ?? "";
    const hit = quotaCache.get(sealed);
    if (hit && Date.now() - hit.at < quotaTtlMs) return hit.value;
    let access = "";
    try {
      access = await unseal(sealed);
    } catch (e) {
      return { error: cleanDetail(e?.message ?? e), signIn: "expired" };
    }
    try {
      const value = toUsage(await fetchPoolUsage(access), { username: auth.username || auth.accountId || "" });
      quotaCache.set(sealed, { at: Date.now(), value });
      if (quotaCache.size > 8) quotaCache.clear();
      return value;
    } catch (e) {
      if (e?.status !== 401 && e?.status !== 403) return { error: cleanDetail(e?.message ?? e), signIn: "kept" };
      // A refused token may be one the host already renewed; look before spending one.
      const now = await getAuth();
      if (now?.access && now.access !== auth.access) {
        try {
          const value = toUsage(await fetchPoolUsage(await unseal(now.access)), {
            username: now.username || now.accountId || "",
          });
          quotaCache.set(now.access, { at: Date.now(), value });
          return { ...value, signIn: "renewed" };
        } catch (e2) {
          return { error: cleanDetail(e2?.message ?? e2), signIn: "kept" };
        }
      }
      if (!now?.refresh) return { error: "no refresh token; sign in again", signIn: "expired" };
      try {
        const t = await refreshTokensFor(now, await unseal(now.refresh));
        if (!t?.access_token) throw new Error("refresh returned no access token");
        const next = {
          ...now,
          access: await seal(t.access_token, { log }),
          refresh: await seal(t.refresh_token || (await unseal(now.refresh)), { log }),
          expires: Date.now() + lifetimeOf(t.expires_in),
        };
        if (!(await save(next))) {
          return { error: "renewed, but the new tokens could not be saved; sign in again", signIn: "kept" };
        }
        const value = toUsage(await fetchPoolUsage(t.access_token), {
          username: next.username || next.accountId || "",
        });
        quotaCache.set(next.access, { at: Date.now(), value });
        return { ...value, signIn: "renewed" };
      } catch (e2) {
        if (e2?.invalidGrant) return { error: `${cleanDetail(e2?.message ?? e2)}; sign in again`, signIn: "expired" };
        return { error: cleanDetail(e2?.message ?? e2), signIn: "kept" };
      }
    }
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      const p = (cfg.provider[PROVIDER_ID] ??= {});
      p.name ??= "SenseNova Token Plan";
      p.npm ??= NPM;
      p.api ??= baseURL;
      p.models = { ...bootModels(), ...(p.models ?? {}) };
    },

    provider: {
      id: PROVIDER_ID,

      async models(provider, { auth } = {}) {
        const declared =
          provider?.models && Object.keys(provider.models).length > 0 ? provider.models : declareModels();
        if (!auth) return declared;

        let apiKey = "";
        try {
          apiKey = await apiKeyOf(auth);
        } catch (e) {
          log("warn", `sensenova: ${e?.message ?? e}`);
          return fellBack(declared);
        }
        // Signed in for quota only: this account serves no models.
        if (!apiKey) return {};

        // User-pinned models are honoured as they are: a plan read that fails
        // (or a read we cannot trust) must keep them, not replace them.
        const coveredOrThrow = async () => {
          const covered = await planIds(auth);
          if (covered === null) throw Object.assign(new Error("plan read failed"), { planFailed: true });
          return covered;
        };
        try {
          // The plan is asked before the catalogue: coverage that names no
          // models ends here, and /models is never called. A key-only account
          // has no console token to read the plan with, so what its key lists
          // is all there is to go on (plugins#1158).
          const covered = auth.type === "api" ? null : await coveredOrThrow();
          if (covered && !covered.size) {
            log("warn", "sensenova: the account's plan covers no models; listing none");
            return {};
          }
          // The live row decides visibility (which ids this plan serves);
          // normalizeModel keeps the documented capabilities for a known id and
          // lets the live row supply only the current context/output limits.
          const [models, efforts] = await Promise.all([catalog.load(apiKey), modelEfforts.load()]);
          const live = catalogModels(models, { images: hostIsMagpie });
          if (!live.length) {
            log("warn", "sensenova: the live catalogue lists no usable models; keeping the declared models");
            return fellBack(declared);
          }
          const filtered = covered ? filterByPlan(live, covered) : live;
          if (!filtered.length) {
            log("warn", "sensenova: the account's plan covers none of the live catalogue models; listing none");
            return {};
          }
          return Object.fromEntries(
            filtered.map((m) => [
              m.id,
              modelOf(
                {
                  id: m.id,
                  name: m.name,
                  context: m.contextLength,
                  output: m.maxCompletionTokens,
                  input_modalities: m.inputModalities,
                  output_modalities: m.outputModalities,
                  supported_features: m.supportsTools ? ["tools"] : [],
                  reasoning: m.reasoning,
                  efforts: m.efforts,
                  effortLevels: efforts.get(m.id),
                },
                wireFor(PROVIDER_ID, m.id, options, { chat: (m.outputModalities ?? ["text"]).includes("text") }),
              ),
            ]),
          );
        } catch (e) {
          // The user's own pins survive a failed listing untouched.
          if (e?.planFailed && provider?.models && Object.keys(provider.models).length) {
            log("warn", "sensenova: plan read failed; keeping the pinned models");
            return provider.models;
          }
          // A 401/403 says this key is refused: advertising models would be a lie.
          if (e?.status === 401 || e?.status === 403) {
            log("warn", `sensenova: the API key was refused (HTTP ${e.status}); listing no models`);
            return {};
          }
          log("warn", `sensenova: keeping the declared models (${e?.message ?? e})`);
          return fellBack(declared);
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      refreshLead: EARLY_MS,
      rotating: true,
      maxConcurrency: 1,

      options: [
        {
          key: "create_key",
          label: "Create an API key on sign-in",
          labels: {
            zh: "登录时自动创建 API Key",
            "zh-TW": "登入時自動建立 API Key",
            ja: "サインイン時に API Key を自動作成",
            de: "Bei Anmeldung automatisch einen API Key erstellen",
          },
          description:
            "After a browser or account-password sign-in, reuse the account's magpie API key or create one if it has none.",
          descriptions: {
            zh: "浏览器或账号密码登录后，复用账号里名为 magpie 的 Key；没有时才创建一个。",
            "zh-TW": "瀏覽器或帳號密碼登入後，重用帳號裡名為 magpie 的 Key；沒有時才建立一個。",
            ja: "ブラウザーまたはアカウントパスワードでサインインした後、アカウントの magpie Key を再利用し、なければ作成します。",
            de: "Nach einer Browser- oder Passwort-Anmeldung wird der magpie-Key des Kontos wiederverwendet oder, falls keiner existiert, erstellt.",
          },
          default: true,
        },
        {
          key: "prune_old_keys",
          label: "Prune old magpie API keys",
          labels: {
            zh: "清理旧的 magpie API Key",
            "zh-TW": "清理舊的 magpie API Key",
            ja: "古い magpie API Key を削除",
            de: "Alte magpie API Keys löschen",
          },
          description:
            "Keep this account's newest two magpie keys and delete older ones. Keys with other names and keys whose creation time cannot be read are never deleted.",
          descriptions: {
            zh: "只保留本账号最新的两个 magpie Key，删除更旧的。其他名字的 Key、以及创建时间读不出的 Key 永不删除。",
            "zh-TW": "只保留本帳號最新的兩個 magpie Key，刪除更舊的。其他名字的 Key、以及建立時間讀不出的 Key 永不刪除。",
            ja: "このアカウントの最新の 2 つの magpie Key だけを残し、それより古いものを削除します。別名の Key と、作成日時を読めない Key は削除しません。",
            de: "Behält die zwei neuesten magpie Keys dieses Kontos und löscht ältere. Keys mit anderem Namen und Keys ohne lesbare Erstellungszeit werden nie gelöscht.",
          },
          confirm: "Older magpie keys of this account will be deleted; keys with other names are kept.",
          confirms: {
            zh: "本账号较旧的 magpie Key 会被删除；其他名字的 Key 会保留。",
            "zh-TW": "本帳號較舊的 magpie Key 會被刪除；其他名字的 Key 會保留。",
            ja: "このアカウントの古い magpie Key は削除されます。別名の Key は保持されます。",
            de: "Ältere magpie Keys dieses Kontos werden gelöscht; Keys mit anderem Namen bleiben erhalten.",
          },
        },
      ],

      methods: [
        {
          type: "oauth",
          label: "Browser sign-in (creates an API key)",
          /**
           * The plugin opens a one-off Chromium itself, captures the OAuth
           * redirect before the console SPA consumes the code, and returns
           * opened:true with url:"" so magpie does not open a second page.
           */
          async authorize() {
            // through _internal so a test can stand in for the browser
            if (!_internal.browserAvailable()) {
              throw new Error(
                "No Chromium browser was found (or no display is available). Use the account password method or an API key instead.",
              );
            }
            const pkce = createPkce();
            const authorizeUrl = buildAuthorizeUrl(pkce);
            const session = await _internal.startLoginCapture({
              authorizeUrl,
              expectedState: pkce.state,
              timeoutMs: loginTimeoutMs,
              browserPath,
              log: (message) => log("info", `sensenova: ${message}`),
            });
            return {
              url: "",
              opened: true,
              instructions:
                "A one-off browser window is open. Sign in to the SenseNova console there (password, SMS code or QR code); " +
                "the plugin captures the redirect and reuses or creates the magpie API key on this account (it may delete older magpie keys).",
              method: "auto",
              async callback() {
                try {
                  const { code, state } = await session.result;
                  const tokens = await exchangeCode({ code, verifier: pkce.verifier, state });
                  if (!tokens?.access_token) throw new Error("the token response has no access_token");
                  if (!tokens?.refresh_token) throw new Error("the token response has no refresh_token (offline scope missing)");
                  const { username, uid } = identityFromTokens(tokens);
                  // a stable id for the saved account even when the token
                  // carries no username
                  const accountId = username || uid || `sensenova-${keyFingerprint(tokens.refresh_token)}`;
                  let apiKey = "";
                  if (createKeyOn()) {
                    apiKey = await ensureKey(tokens.access_token, {
                      baseURL,
                      prune: pruneOn(),
                      log,
                    });
                  }
                  return {
                    type: "success",
                    accountId,
                    uid,
                    username,
                    refresh: await seal(tokens.refresh_token, { log }),
                    access: await seal(tokens.access_token, { log }),
                    expires: Date.now() + lifetimeOf(tokens.expires_in),
                    ...(apiKey ? { apiKey: await seal(apiKey, { log }) } : {}),
                    tokenHost: "browser",
                  };
                } catch (e) {
                  return { type: "failed", error: cleanDetail(e?.message ?? e) };
                } finally {
                  await session.close();
                }
              },
            };
          },
        },
        {
          type: "oauth",
          label: "Account password (headless fallback)",
          prompts: [
            {
              type: "input",
              key: "username",
              message: "Your SenseNova console account",
              validate: (v) => (String(v ?? "").trim() ? undefined : "account is required"),
            },
            {
              type: "password",
              key: "password",
              message: "Your SenseNova console password (sealed to a JWE before it leaves this machine)",
              validate: (v) => (String(v ?? "").trim() ? undefined : "password is required"),
            },
            {
              type: "password",
              key: "apiKey",
              message: "A Token Plan API key (optional; leave blank to reuse or create one on this account)",
              placeholder: "sk-...",
              validate: (v) => {
                const s = String(v ?? "").trim();
                return s === "" || s.startsWith("sk-") ? undefined : "the key starts with sk-";
              },
            },
          ],
          authorize(inputs) {
            const username = String(inputs?.username ?? "").trim();
            const password = String(inputs?.password ?? "");
            if (!username || !password) throw new Error("enter the console account and password");
            const apiKeyInput = normalizeApiKey(inputs?.apiKey);
            return {
              url: "",
              instructions: "Signs in to the SenseNova console; the password is sealed and never stored.",
              method: "auto",
              async callback() {
                try {
                  const t = await passwordLogin(username, password);
                  if (apiKeyInput) {
                    try {
                      await probeApiKey(apiKeyInput, baseURL);
                    } catch (e) {
                      if (e?.status === 401 || e?.status === 403) {
                        return { type: "failed", error: "the API key was refused; check it and try again" };
                      }
                    }
                  }
                  const apiKey =
                    apiKeyInput ||
                    (createKeyOn()
                      ? await ensureKey(t.access, { baseURL, prune: pruneOn(), log }).catch((e) => {
                          // A key store that refuses this session must not turn
                          // a working sign-in into a failed one: the account can
                          // still read its credit pools without a model key.
                          log("warn", `sensenova: could not prepare an API key during password sign-in (${cleanDetail(e?.message ?? e)}); signing in without models`);
                          return "";
                        })
                      : "");
                  return {
                    type: "success",
                    accountId: username,
                    uid: username,
                    username,
                    access: await seal(t.access, { log }),
                    refresh: await seal(t.refresh, { log }),
                    expires: t.expires,
                    ...(apiKey ? { apiKey: await seal(apiKey, { log }) } : {}),
                    tokenHost: "password",
                  };
                } catch (e) {
                  return { type: "failed", error: passwordSignInError(e) };
                }
              },
            };
          },
        },
        apiKeyMethod({
          label: "API key only (models, no credit pools)",
          message: "Token Plan API key (console → API Keys)",
          baseURL,
          log,
        }),
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        const apiKey = await apiKeyOf(auth);
        if (!apiKey) return {};
        return { baseURL, apiKey };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { error: "not signed in" };
        if (auth.type === "api") {
          return {
            error: "This account signed in with an API key only: models work, credit pools are not visible.",
            signIn: "kept",
          };
        }
        if (!auth.access) return { error: "not signed in", signIn: "expired" };
        const value = await readUsage(getAuth, auth);
        if (value?.error) return value;
        return { ...value, user: auth.username || auth.accountId || value.user || "sensenova" };
      },

      async refresh(auth) {
        if (auth?.type !== "oauth" || !auth.access || !auth.refresh) return undefined;
        let refreshToken = "";
        try {
          refreshToken = await unseal(auth.refresh);
        } catch (e) {
          throw Object.assign(new Error(cleanDetail(e?.message ?? e)), { signIn: "expired" });
        }
        if (!refreshToken) throw Object.assign(new Error("no refresh token; sign in again"), { signIn: "expired" });
        try {
          const t = await refreshTokensFor(auth, refreshToken);
          if (!t?.access_token) throw new Error("refresh returned no access_token");
          return {
            access: await seal(t.access_token, { log }),
            refresh: await seal(t.refresh_token || refreshToken, { log }),
            expires: Date.now() + lifetimeOf(t.expires_in),
          };
        } catch (e) {
          const error = new Error(`refresh failed: ${cleanDetail(e?.message ?? e)}`);
          error.dead = Boolean(e?.invalidGrant);
          if (e?.invalidGrant) error.signIn = "expired";
          throw error;
        }
      },
    },
  };
}

/** Tests point ENDPOINTS at a local fake and replace the crypto/launcher. */
export const _internal = {
  ENDPOINTS,
  startLoginCapture,
  passwordLogin,
  refreshToken: refreshPasswordTokens,
  ensureKey,
  browserAvailable,
  seal,
  unseal,
  ...walkInternals,
  EARLY_MS,
  modelOf,
  usageOf,
  toUsage,
  poolsOf,
};

export default SenseNovaAuthPlugin;
