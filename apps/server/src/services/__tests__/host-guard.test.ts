import { describe, it, expect, afterEach, vi } from 'vitest'
import { checkImapTarget } from '../email/host-guard.js'

const resolveTo = (...addresses: string[]) => async () => addresses

afterEach(() => vi.unstubAllEnvs())

describe('checkImapTarget', () => {
  it('allows public IMAP hosts on standard ports', async () => {
    expect(await checkImapTarget('imap.gmail.com', 993, resolveTo('142.250.0.108'))).toBeNull()
    expect(await checkImapTarget('imap.example.com', 143, resolveTo('2606:4700::1111'))).toBeNull()
  })

  it.each([
    ['loopback', '127.0.0.1'], ['RFC1918 10/8', '10.1.2.3'], ['RFC1918 192.168/16', '192.168.1.10'],
    ['RFC1918 172.16/12', '172.20.0.5'], ['link-local / cloud metadata', '169.254.169.254'], ['CGNAT', '100.64.1.1'],
    ['IPv6 loopback', '::1'], ['IPv6 ULA', 'fd00::1'], ['IPv4-mapped IPv6', '::ffff:10.0.0.1'], ['unspecified', '0.0.0.0'],
  ])('rejects %s', async (_label, address) => {
    expect(await checkImapTarget('mail.internal', 993, resolveTo(address))).toMatch(/內部網路/)
  })

  it('rejects when any resolved address is private', async () => {
    expect(await checkImapTarget('mixed.example', 993, resolveTo('8.8.8.8', '10.0.0.1'))).toMatch(/內部網路/)
  })

  it('rejects private IP literals without resolving', async () => {
    const resolve = vi.fn()
    expect(await checkImapTarget('192.168.0.1', 993, resolve)).toMatch(/內部網路/)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('rejects non-IMAP ports, which would otherwise allow probing arbitrary services', async () => {
    expect(await checkImapTarget('imap.gmail.com', 22, resolveTo('142.250.0.108'))).toMatch(/993/)
    expect(await checkImapTarget('imap.gmail.com', 6379, resolveTo('142.250.0.108'))).toMatch(/993/)
  })

  it('reports unknown hosts', async () => {
    expect(await checkImapTarget('nope.invalid', 993, async () => { throw new Error('ENOTFOUND') })).toMatch(/找不到/)
  })

  it('IMAP_ALLOW_PRIVATE_HOSTS=true lifts both restrictions (local IMAP bridges)', async () => {
    vi.stubEnv('IMAP_ALLOW_PRIVATE_HOSTS', 'true')
    expect(await checkImapTarget('127.0.0.1', 1143, resolveTo('127.0.0.1'))).toBeNull()
  })
})
