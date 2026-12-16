/**
 * Bounded resend for SenseNova's `safety check failed` 400.
 *
 * The vendor answers some requests with HTTP 400, type
 * `failed_precondition_error`, message `safety check failed` and a request
 * id. The same request has been seen to answer later, so this treats the
 * rejection as possibly transient and resends the same body at most twice,
 * after a short backoff.
 *
 * This rests on the assumption that a content-related rejection may still be
 * transient (for example a node-level fault) rather than a verdict on the
 * content. That assumption is unverified; the retry is deliberately small
 * (two resends, 1s and 2s) so a real refusal only costs a short delay.
 *
 * Only the vendor's exact error shape is matched: HTTP 400 with
 * `failed_precondition_error` and `safety check failed` in the message. Every
 * other status and body passes through untouched. The final vendor response
 * is returned as it came, so its request id (header or body) reaches the
 * host unchanged.
 */

const SAFETY_MESSAGE = /safety check failed/i;
const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF_MS = [1_000, 2_000];

function isReusableBody(body) {
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    body instanceof FormData
  );
}

async function readError(response) {
  try {
    const text = await response.clone().text();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const error = parsed.error && typeof parsed.error === "object" ? parsed.error : parsed;
    return error && typeof error === "object" ? error : null;
  } catch {
    return null;
  }
}

/** True only for SenseNova's `safety check failed` 400. */
export async function isSafetyCheckResponse(response) {
  if (!response || response.status !== 400) return false;
  const error = await readError(response);
  if (!error || error.type !== "failed_precondition_error") return false;
  return SAFETY_MESSAGE.test(String(error.message ?? ""));
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function replayOf(input, init) {
  if (input instanceof Request && (init?.body === undefined || init?.body === null)) {
    try {
      const body = await input.clone().text();
      const replay = () =>
        new Request(input.url, {
          method: input.method,
          headers: input.headers,
          body: body || undefined,
          signal: input.signal,
        });
      return { input, init, replay };
    } catch {
      return null;
    }
  }
  if (!isReusableBody(init?.body)) return null;
  return { input, init, replay: () => input };
}

/**
 * Wrap a fetch so the vendor's `safety check failed` 400 is resent up to
 * `retries` times (default 2) with `backoff` (default 1s, 2s). The last
 * response is returned untouched, including its request id.
 */
export function safetyRetryFetch(
  next,
  { log, retries = DEFAULT_RETRIES, backoff = DEFAULT_BACKOFF_MS } = {},
) {
  return async function senseNovaSafetyRetryFetch(input, init = {}) {
    const replay = await replayOf(input, init);
    let response = await next(input, init);
    let attempts = 0;
    while (attempts < retries && (await isSafetyCheckResponse(response))) {
      if (!replay || init?.signal?.aborted) break;
      const wait = backoff[Math.min(attempts, backoff.length - 1)] ?? 0;
      attempts++;
      log?.("warn", `sensenova: safety check failed (HTTP 400); retrying in ${wait}ms (${attempts}/${retries})`);
      if (!(await sleep(wait, init?.signal))) break;
      response = await next(replay.replay(), replay.init);
    }
    if (attempts > 0) {
      if (await isSafetyCheckResponse(response)) {
        log?.("warn", `sensenova: safety check failed after ${attempts} retries; returning the vendor's error`);
      } else {
        log?.("info", `sensenova: safety check cleared after ${attempts} retry(ies)`);
      }
    }
    return response;
  };
}
