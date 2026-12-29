/**
 * Route magpie's System One call to SenseNova's decision path.
 *
 * magpie's plugin provider asks a decision model's plugin at
 * `{loader baseURL}/systemone` (upstream contract: the provider says
 * `decide: true`, the model says `decides: true`, and `Provider.Decide` is
 * the plugin's own `/v1` base). SenseNova's chat base is
 * `https://token.sensenova.cn/v1`, while its decision API lives beside it at
 * `https://token.sensenova.cn/sensenova-decision/v1/systemone`. The loader
 * gives one base URL for every request, so the plugin's own fetch rewrites
 * that one path before it leaves; chat and image requests are untouched.
 *
 * Only a request to the System One path is rewritten. Every other request,
 * every method and every body passes through as it came.
 */
import { DECISION_BASE_URL, DEFAULT_BASE_URL } from "./models.mjs";

export const SYSTEM_ONE_PATH = "/systemone";
export const DECISION_PATH = "/sensenova-decision/v1/systemone";

/**
 * SenseNova's System One URL for a chat base. The default base's `/v1`
 * segment is replaced, not appended to, so a host or test pointing the
 * provider at a local origin keeps working.
 */
export function decisionEndpoint(baseURL = DEFAULT_BASE_URL) {
  try {
    const root = new URL(baseURL);
    const prefix = root.pathname.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
    return `${root.origin}${prefix}${DECISION_PATH}`;
  } catch {
    return DECISION_BASE_URL + "/systemone";
  }
}

function pathOf(input) {
  const raw = input instanceof Request ? input.url : String(input ?? "");
  try {
    return new URL(raw, "http://localhost").pathname;
  } catch {
    return "";
  }
}

/** True only for the System One request magpie makes for a decision model. */
export function isSystemOneRequest(input) {
  return pathOf(input).endsWith(SYSTEM_ONE_PATH);
}

/**
 * The fetch wrapper: a System One POST goes to the vendor's decision path.
 *
 * magpie's host calls a loader's fetch with a URL string and an init holding
 * the body, which is the path this handles. A Request input is rebuilt at the
 * new address so a caller using fetch semantics still works.
 */
export function systemoneFetch(next, { baseURL = DEFAULT_BASE_URL } = {}) {
  const endpoint = decisionEndpoint(baseURL);
  return async function senseNovaSystemOne(input, init = {}) {
    if (!isSystemOneRequest(input)) return next(input, init);
    if (input instanceof Request && (init.body === undefined || init.body === null)) {
      return next(new Request(endpoint, input), init);
    }
    return next(endpoint, init);
  };
}
