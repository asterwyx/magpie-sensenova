/**
 * At-rest encryption for credentials when Windows DPAPI is not available.
 *
 * The ciphertext is AES-256-GCM. Its random key lives outside
 * plugin-auth.json, in a 0600 file or in a restricted injection:
 * SENSENOVA_SECRET_KEY (base64 32-byte key) or
 * SENSENOVA_SECRET_KEY_FILE (owner-only file).
 *
 * This protects copies of the auth file that do not also carry the key. It
 * cannot protect against a process running as the same user (or root): that
 * process can read both the key and the ciphertext.
 */

import { randomBytes, webcrypto } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, link, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const KEY_ENV = "SENSENOVA_SECRET_KEY";
export const KEY_FILE_ENV = "SENSENOVA_SECRET_KEY_FILE";
export const SELF_PREFIX = "aesgcm:v1:";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const AAD = new TextEncoder().encode("magpie-sensenova/credential/v1");

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** Whether a stored credential is in this module's AES-GCM format. */
export function isSelfEncrypted(value) {
  return typeof value === "string" && value.startsWith(SELF_PREFIX);
}

function base64Key(text, source) {
  const compact = String(text ?? "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]{43}={0,2}$/.test(compact)) {
    throw new Error(`${source} is not a base64 32-byte key`);
  }
  const key = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (key.length !== KEY_BYTES) throw new Error(`${source} is not a 32-byte key`);
  return key;
}

/** The per-platform default key path; SENSENOVA_SECRET_KEY_FILE overrides it. */
export function defaultKeyFile(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), "AppData", "Local");
    return join(base, "magpie-sensenova", "secret.key");
  }
  if (platform === "darwin") {
    return join(env.HOME || homedir(), "Library", "Application Support", "magpie-sensenova", "secret.key");
  }
  return join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "magpie-sensenova", "secret.key");
}

async function privateFile(path, injected, platform) {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("the secret key path is not a regular file");
  if (platform !== "win32" && (info.mode & 0o077) !== 0) {
    if (injected) {
      throw new Error("the injected secret key file must be readable by its owner only (0600 or stricter)");
    }
    await chmod(path, 0o600);
    const tightened = await stat(path);
    if ((tightened.mode & 0o077) !== 0) {
      throw new Error("the secret key file could not be tightened to 0600");
    }
  }
}

async function readKeyFile(path, injected, platform) {
  await privateFile(path, injected, platform);
  return base64Key(await readFile(path, "utf8"), "the secret key file");
}

async function makeKeyFile(path, platform) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (platform !== "win32") await chmod(directory, 0o700);

  const key = randomBytes(KEY_BYTES);
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const content = `${key.toString("base64")}\n`;
  await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
  if (platform !== "win32") await chmod(temporary, 0o600);
  try {
    try {
      await link(temporary, path);
    } catch (e) {
      if (e?.code === "EEXIST") return;
      // Some filesystems do not support hard links; copy with O_EXCL instead.
      try {
        await copyFile(temporary, path, fsConstants.COPYFILE_EXCL);
        if (platform !== "win32") await chmod(path, 0o600);
      } catch (e2) {
        if (e2?.code !== "EEXIST") throw e2;
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function createOrReadKey(path, injected, platform) {
  try {
    return await readKeyFile(path, injected, platform);
  } catch (e) {
    if (e?.code !== "ENOENT" || injected) throw e;
  }
  await makeKeyFile(path, platform);
  return readKeyFile(path, false, platform);
}

/**
 * A key ring with its own environment and platform. Tests use a temporary
 * directory or an injected key without touching the user's real state.
 */
export function createSelfEncryption({ env = process.env, platform = process.platform } = {}) {
  const injectedFile = env[KEY_FILE_ENV] ? resolve(env[KEY_FILE_ENV]) : "";
  const path = injectedFile || defaultKeyFile(env, platform);
  let cached;

  async function key() {
    if (cached) return cached;
    if (env[KEY_ENV]) {
      cached = base64Key(env[KEY_ENV], `$${KEY_ENV}`);
    } else {
      cached = await createOrReadKey(path, Boolean(injectedFile), platform);
    }
    return cached;
  }

  async function encrypt(value) {
    const text = typeof value === "string" ? value : value == null ? "" : String(value);
    if (!text) return "";
    const iv = randomBytes(IV_BYTES);
    const imported = await webcrypto.subtle.importKey("raw", await key(), { name: "AES-GCM" }, false, ["encrypt"]);
    const sealed = new Uint8Array(
      await webcrypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: AAD, tagLength: TAG_BYTES * 8 },
        imported,
        new TextEncoder().encode(text),
      ),
    );
    return SELF_PREFIX + Buffer.concat([iv, Buffer.from(sealed)]).toString("base64url");
  }

  async function decrypt(value) {
    const text = String(value ?? "");
    if (!text.startsWith(SELF_PREFIX)) throw new Error("not an AES-GCM credential");
    const packed = Buffer.from(text.slice(SELF_PREFIX.length), "base64url");
    if (packed.length < IV_BYTES + TAG_BYTES) throw new Error("the AES-GCM credential is truncated");
    const iv = packed.subarray(0, IV_BYTES);
    const sealed = packed.subarray(IV_BYTES);
    const imported = await webcrypto.subtle.importKey("raw", await key(), { name: "AES-GCM" }, false, ["decrypt"]);
    try {
      const plain = await webcrypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: AAD, tagLength: TAG_BYTES * 8 },
        imported,
        sealed,
      );
      return new TextDecoder().decode(plain);
    } catch {
      throw new Error("凭据解密失败：本机自加密密钥无法解开该密文（密钥已更换、文件损坏或来源不同）");
    }
  }

  return { encrypt, decrypt, keyFile: path };
}
