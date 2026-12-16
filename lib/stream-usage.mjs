/**
 * Final usage for streamed Chat Completions.
 *
 * magpie times a reply's output speed and counts its tokens from the
 * vendor's own usage block. An OpenAI-compatible stream carries that block
 * only when the request asks for it (`stream_options.include_usage`), and a
 * Chat request magpie relays to a plugin provider keeps the client's body
 * as it came: a client that asks for no usage gets no token count, so the
 * gateway has nothing to time a speed by. This wrapper adds the ask for
 * streaming Chat Completions alone; an explicit `include_usage` is the
 * client's word and is never overridden, and every other request passes
 * untouched.
 */
import { isChatCompletions, readBodyText } from "./context-guard.mjs";

/**
 * Add `stream_options.include_usage: true` to a streamed Chat Completions
 * body, in place. `true` when it changed the body.
 */
export function includeStreamUsage(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (body.stream !== true) return false;
  const current = body.stream_options;
  // A malformed value is not ours to fix: the client or another host may
  // have written it, and the vendor's own refusal is clearer than ours.
  if (current !== undefined && current !== null && (typeof current !== "object" || Array.isArray(current))) {
    return false;
  }
  if (current && Object.hasOwn(current, "include_usage")) return false;
  body.stream_options = { ...(current ?? {}), include_usage: true };
  return true;
}

/**
 * The fetch wrapper: a relayed streamed Chat body gains the usage ask.
 * Responses and Messages carry their usage themselves and are left alone.
 */
export function streamUsageFetch(next) {
  return async function senseNovaStreamUsage(input, init = {}) {
    if (!isChatCompletions(input)) return next(input, init);
    const text = await readBodyText(input, init);
    // The cheap gate: a body without a stream field cannot ask for usage.
    if (!text || !text.includes('"stream"')) return next(input, init);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return next(input, init);
    }
    if (!includeStreamUsage(body)) return next(input, init);
    // Fetch semantics: an explicit init.headers overrides the Request's
    // headers; an absent OR explicitly-undefined member leaves them in effect.
    const source = init.headers !== undefined
      ? init.headers
      : (input instanceof Request ? input.headers : undefined);
    const headers = new Headers(source);
    headers.delete("content-length");
    return next(input, { ...init, headers, body: JSON.stringify(body) });
  };
}
