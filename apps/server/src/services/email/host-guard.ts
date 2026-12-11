import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

/**
 * Any signed-in member can make the server open an IMAP connection to a
 * host:port of their choosing (POST /api/email/test and the scans that follow
 * /save). Without a check that is an internal port scanner: connect-refused vs
 * timeout errors reveal what is listening on the LAN or in the Docker network.
 *
 * Default policy: standard IMAP ports only, and the host must resolve solely to
 * public addresses. Operators who really do read mail from a private host (for
 * example a local IMAP bridge) opt out with IMAP_ALLOW_PRIVATE_HOSTS=true.
 *
 * The check runs at save/test time; a DNS answer that changes later (rebinding)
 * is out of scope for a family-scale deployment.
 */
const ALLOWED_PORTS = new Set([143, 993])

const PRIVATE = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) PRIVATE.addSubnet(net, prefix, 'ipv6')

function isPrivateAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return PRIVATE.check(address, 'ipv4')
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:10.0.0.1) must be judged as the IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
    return mapped ? PRIVATE.check(mapped[1], 'ipv4') : PRIVATE.check(address, 'ipv6')
  }
  return true
}

export function privateImapHostsAllowed(): boolean {
  return process.env.IMAP_ALLOW_PRIVATE_HOSTS === 'true'
}

/** Returns a user-facing error message, or null when the target is allowed. */
export async function checkImapTarget(
  host: string,
  port: number,
  resolve: (host: string) => Promise<string[]> = async h => (await lookup(h, { all: true })).map(a => a.address),
): Promise<string | null> {
  if (privateImapHostsAllowed()) return null
  if (!ALLOWED_PORTS.has(port)) return 'IMAP 連接埠只能是 993（SSL）或 143'
  let addresses: string[]
  try {
    addresses = isIP(host) ? [host] : await resolve(host)
  } catch {
    return `找不到 IMAP 伺服器 ${host}，請確認主機名稱`
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    return 'IMAP 伺服器不能是內部網路位址。若確實要連本機或區網的 IMAP（例如 mail bridge），請由管理員設定環境變數 IMAP_ALLOW_PRIVATE_HOSTS=true'
  }
  return null
}
