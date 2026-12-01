import { seal } from "./dpapi.mjs";
import { keyNameFor } from "./keys.mjs";
import { cleanDetail, jwtPayload, keyFingerprint } from "./protocol.mjs";

export const AI_CONSOLE_ORIGIN = "https://platform.sensenova.ai";
const AI_KEYS_URL = "https://iam.ms-sc-01.maoshanwangtechapi.com/iam/idp/v1/apiKeys";

export async function completeAISignIn(session, { log, fetchImpl = fetch } = {}) {
  try {
    const accessToken = await session.result;
    if (!accessToken) throw new Error("The international console did not return a login session");
    const claims = jwtPayload(accessToken);
    const displayname = keyNameFor(claims?.ext?.user_id || claims?.sub);
    const response = await fetchImpl(AI_KEYS_URL, {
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
    return {
      type: "success",
      key: await seal(key, { log }),
      access: await seal(accessToken, { log }),
      metadata: { email: `key:${keyFingerprint(key)}` },
    };
  } catch (error) {
    return { type: "failed", error: cleanDetail(error?.message ?? error) };
  } finally {
    await session.close();
  }
}
