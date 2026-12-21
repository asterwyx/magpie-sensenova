// Imported first by every test here: nothing a test runs reaches
// SenseNova. fetch and HTTP/2 go to this machine (a test's fake) or fail, so
// a test left without its fake can't send a password or a token to
// platform.sensenova.cn, iam.sensecoreapi.cn or signin.sensecore.cn.
import http2 from "node:http2"
import { isIPv4, isIPv6 } from "node:net"

// Keep the credential cipher's key in memory for tests: no test writes a key
// into the developer's state directory, and every test process can decrypt
// what another one sealed.
process.env.SENSENOVA_SECRET_KEY ||= Buffer.alloc(32, 0x5a).toString("base64")

// loopback(host): localhost, 127.0.0.0/8, ::1, or 127.0.0.0/8 mapped into
// IPv6 (::ffff:127.x.x.x), bracketed or not, in any case.
function ipv6Words(text) {
  if (!isIPv6(text) || text.includes("%")) return null
  const halves = text.split("::")
  if (halves.length > 2) return null
  const words = (part) => {
    if (part === "") return []
    const out = []
    for (const group of part.split(":")) {
      if (isIPv4(group)) {
        const [a, b, c, d] = group.split(".").map(Number)
        out.push((a << 8) | b, (c << 8) | d)
      } else if (/^[0-9a-f]{1,4}$/i.test(group)) out.push(parseInt(group, 16))
      else return null
    }
    return out
  }
  const head = words(halves[0])
  const tail = halves.length === 2 ? words(halves[1]) : []
  if (!head || !tail) return null
  const fill = 8 - head.length - tail.length
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null
  return [...head, ...Array(fill).fill(0), ...tail]
}

function loopback(host) {
  let h = String(host ?? "localhost").toLowerCase()
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1)
  if (h === "localhost") return true
  if (isIPv4(h)) return h.split(".")[0] === "127"
  const w = ipv6Words(h)
  if (!w) return false
  if (w.slice(0, 5).some((x) => x !== 0)) return false
  if (w[5] === 0 && w[6] === 0) return w[7] === 1 // ::1
  return w[5] === 0xffff && w[6] >> 8 === 0x7f // ::ffff:127.x.x.x
}

function local(value) {
  let url
  try {
    url = new URL(typeof value === "object" && value && "url" in value ? value.url : String(value))
  } catch {
    return false
  }
  return (url.protocol === "http:" || url.protocol === "https:") && loopback(url.hostname)
}

const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (!local(u)) throw new Error("a test asked " + u + " with no fake in place")
  return realFetch(input, init)
}
const connect = http2.connect
http2.connect = (origin, ...rest) => {
  if (!local(String(origin))) throw new Error("a test connected to " + origin)
  return connect(origin, ...rest)
}
