// The local credential cipher: AES-256-GCM, a separate 0600 key file, and
// restricted key injection. The auth file carries only ciphertext.
import "./nonet.mjs"
import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSelfEncryption, defaultKeyFile, SELF_PREFIX } from "./lib/crypto.mjs"

const dirs = []
function temporary() {
  const path = mkdtempSync(join(tmpdir(), "sensenova-key-"))
  dirs.push(path)
  return path
}

afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true })
})

test("Linux stores a separate 0600 AES-256-GCM key and decrypts the ciphertext", async () => {
  const root = temporary()
  const ring = createSelfEncryption({ env: { XDG_STATE_HOME: root }, platform: "linux" })
  const cipher = await ring.encrypt("console-password")
  expect(cipher).toStartWith(SELF_PREFIX)
  expect(cipher).not.toContain("console-password")
  expect(await ring.decrypt(cipher)).toBe("console-password")

  const keyPath = join(root, "magpie-sensenova", "secret.key")
  expect(defaultKeyFile({ XDG_STATE_HOME: root }, "linux")).toBe(keyPath)
  expect(statSync(join(root, "magpie-sensenova")).mode & 0o777).toBe(0o700)
  expect(statSync(keyPath).mode & 0o777).toBe(0o600)
  const key = readFileSync(keyPath, "utf8").trim()
  expect(Buffer.from(key, "base64").length).toBe(32)
  expect(JSON.stringify({ password: cipher })).not.toContain(key)
})

test("a key injected through the environment never creates a key file", async () => {
  const root = temporary()
  const key = Buffer.alloc(32, 0x31).toString("base64")
  const ring = createSelfEncryption({
    env: { HOME: root, SENSENOVA_SECRET_KEY: key },
    platform: "linux",
  })
  const cipher = await ring.encrypt("jwt")
  expect(await ring.decrypt(cipher)).toBe("jwt")
  expect(existsSync(join(root, ".local", "state", "magpie-sensenova", "secret.key"))).toBe(false)

  const same = createSelfEncryption({
    env: { HOME: root, SENSENOVA_SECRET_KEY: key },
    platform: "linux",
  })
  expect(await same.decrypt(cipher)).toBe("jwt")
  const other = createSelfEncryption({
    env: { HOME: root, SENSENOVA_SECRET_KEY: Buffer.alloc(32, 0x32).toString("base64") },
    platform: "linux",
  })
  await expect(other.decrypt(cipher)).rejects.toThrow(/解密失败/)
})

test("a file-injected key must be owner-only", async () => {
  const root = temporary()
  const path = join(root, "secret.key")
  writeFileSync(path, Buffer.alloc(32, 0x44).toString("base64") + "\n", { mode: 0o600 })
  const ring = createSelfEncryption({
    env: { SENSENOVA_SECRET_KEY_FILE: path },
    platform: "linux",
  })
  const cipher = await ring.encrypt("password")
  expect(await ring.decrypt(cipher)).toBe("password")

  chmodSync(path, 0o644)
  const loose = createSelfEncryption({
    env: { SENSENOVA_SECRET_KEY_FILE: path },
    platform: "linux",
  })
  await expect(loose.encrypt("password")).rejects.toThrow(/owner only/)
})

test("every seal uses a fresh IV, and a modified ciphertext is refused", async () => {
  const ring = createSelfEncryption({ env: { SENSENOVA_SECRET_KEY: Buffer.alloc(32, 0x55).toString("base64") } })
  const first = await ring.encrypt("same")
  const second = await ring.encrypt("same")
  expect(first).not.toBe(second)

  const packed = Buffer.from(first.slice(SELF_PREFIX.length), "base64url")
  packed[packed.length - 1] ^= 1
  const tampered = SELF_PREFIX + packed.toString("base64url")
  await expect(ring.decrypt(tampered)).rejects.toThrow(/解密失败/)
})
