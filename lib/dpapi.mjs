/**
 * Credential sealing: DPAPI on Windows, AES-256-GCM elsewhere.
 *
 * Windows stores "dpapi:<base64>", readable only by the current Windows user.
 * If DPAPI cannot load, or refuses in this session (roaming or damaged
 * profile, a session without the user's credentials), the value is encrypted
 * with the local AES-256-GCM key instead. Nothing falls back to plaintext.
 *
 * Other platforms store "aesgcm:v1:<base64url>"; the random key lives in a
 * separate 0600 file or a restricted injection. See lib/crypto.mjs.
 *
 * Values without either prefix are legacy plaintext and remain readable.
 * Passwords are migrated by index.mjs; if that migration cannot persist the
 * ciphertext, the password is dropped rather than kept on disk.
 */

import { createSelfEncryption, isSelfEncrypted } from "./crypto.mjs";

const PREFIX = "dpapi:";
const local = createSelfEncryption();

/**
 * FFI 用的常驻缓冲区。
 *
 * 关键：Bun 的 ptr() 只给地址、不阻止 GC。任何"短命临时对象"（输入数据本体、
 * DATA_BLOB 结构体、输出结构体）都可能在系统调用期间被回收，让 DPAPI 读到
 * 已释放的内存——实测在内存压力下会返回失败或解出 4 字节乱码。这里把三个
 * 缓冲区全部放在模块级（生命周期与进程一致），held.data 在每次调用前指向输入。
 * 两个函数各自同步完成 FFI，不会交错，所以一组缓冲区就够。
 */
const held = {
  data: null,
  inBlob: new Uint8Array(16),
  outBlob: new Uint8Array(16),
};

/** 填 DATA_BLOB { DWORD cbData; BYTE *pbData; }（x64 下含 4 字节对齐填充）。 */
function fillBlob(target, buf, ptr) {
  const dv = new DataView(target.buffer);
  dv.setUint32(0, buf.length, true);
  dv.setBigUint64(8, BigInt(ptr(buf)), true);
  return target;
}

/**
 * 读 DATA_BLOB 的输出，并交还系统分配的内存。
 *
 * 关键：`toArrayBuffer()` 返回的是**视图**，不是拷贝——LocalFree 之后那块内存
 * 就可能被堆复用/覆盖（实测大尺寸密文的头部会被堆元数据改写，看起来像"魔数
 * 位移 8 字节"）。所以必须先把字节拷出来，再 LocalFree。
 */
function readBlob(target, toArrayBuffer, localFree) {
  const dv = new DataView(target.buffer);
  const size = dv.getUint32(0, true);
  const p = dv.getBigUint64(8, true);
  if (!p || !size) return null;
  const out = Buffer.from(new Uint8Array(toArrayBuffer(Number(p), 0, size))); // new Uint8Array(arrayBuffer) 是拷贝
  localFree(Number(p));
  return out;
}

let apiPromise = null;
let testApi;

/** Tests force a working or a failing DPAPI; call with null to restore. */
export function _setCryptoForTests(api) {
  testApi = api;
  apiPromise = null;
}

/** 惰性初始化 crypt32/kernel32；非 Windows 返回 null。 */
function crypt32() {
  if (testApi !== undefined) {
    if (testApi?.loadError) throw new Error(testApi.loadError);
    return Promise.resolve(testApi);
  }
  if (!apiPromise) {
    apiPromise = (async () => {
      if (process.platform !== "win32") return null;
      const { dlopen, FFIType, ptr, toArrayBuffer } = await import("bun:ffi");
      const { symbols } = dlopen("crypt32.dll", {
        CryptProtectData: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
          returns: FFIType.bool,
        },
        CryptUnprotectData: {
          args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr],
          returns: FFIType.bool,
        },
      });
      const { symbols: k32 } = dlopen("kernel32.dll", {
        LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
      });

      return {
        protect(plain) {
          held.data = Buffer.from(plain, "utf8");
          fillBlob(held.inBlob, held.data, ptr);
          const ok = symbols.CryptProtectData(ptr(held.inBlob), null, null, null, null, 0, ptr(held.outBlob));
          const out = ok ? readBlob(held.outBlob, toArrayBuffer, k32.LocalFree) : null;
          held.data = null;
          if (!ok) throw new Error("CryptProtectData 调用失败");
          if (!out) throw new Error("CryptProtectData 没有返回密文");
          return out;
        },
        unprotect(sealed) {
          held.data = Buffer.from(sealed);
          fillBlob(held.inBlob, held.data, ptr);
          const ok = symbols.CryptUnprotectData(ptr(held.inBlob), null, null, null, null, 0, ptr(held.outBlob));
          const out = ok ? readBlob(held.outBlob, toArrayBuffer, k32.LocalFree) : null;
          held.data = null;
          if (!ok) throw new Error("CryptUnprotectData 调用失败");
          if (!out) throw new Error("CryptUnprotectData 没有返回明文");
          return out;
        },
      };
    })().catch((e) => {
      throw new Error(`Windows DPAPI 初始化失败: ${e?.message ?? e}`);
    });
  }
  return apiPromise;
}

/** Whether a stored credential is sealed by DPAPI or the local AES-GCM key. */
export function isSealed(value) {
  return typeof value === "string" && (value.startsWith(PREFIX) || isSelfEncrypted(value));
}

/**
 * Seal a string. Empty values stay empty.
 *
 * DPAPI is preferred on Windows. If it is unavailable, the value is encrypted
 * locally; a failure to do either is an error, never a plaintext write.
 */
export async function seal(value, { log } = {}) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!text) return "";
  let api = null;
  try {
    api = await crypt32();
  } catch (e) {
    log?.(
      "warn",
      `sensenova: DPAPI could not be loaded (${e?.message ?? e}); ` +
        "encrypting the credential with the local AES-256-GCM key instead",
    );
    return local.encrypt(text);
  }
  if (!api) return local.encrypt(text);
  try {
    return PREFIX + api.protect(text).toString("base64");
  } catch (e) {
    log?.(
      "warn",
      `sensenova: DPAPI cannot seal in this Windows session (${e?.message ?? e}); ` +
        "encrypting the credential with the local AES-256-GCM key instead",
    );
    return local.encrypt(text);
  }
}

/**
 * Unseal a stored value. Legacy values without a prefix are returned as-is;
 * the password migration in index.mjs is what removes those at rest.
 */
export async function unseal(value) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!text) return "";
  if (isSelfEncrypted(text)) return local.decrypt(text);
  if (!text.startsWith(PREFIX)) return text;
  const api = await crypt32();
  if (!api) throw new Error("这是 Windows DPAPI 密封的凭据，但当前环境没有 DPAPI，无法解开");
  try {
    return api.unprotect(Buffer.from(text.slice(PREFIX.length), "base64")).toString("utf8");
  } catch {
    throw new Error("凭据解密失败：DPAPI 密文不属于当前 Windows 用户（换机器/换用户后需要重新登录）");
  }
}
