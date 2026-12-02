/** IPv4 addresses from the carrier-grade NAT range used by Tailscale. */
export function isTailscaleIPv4(host: string) {
  const parts = host.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9][0-9]{0,2})$/.test(part)))
    return false
  const bytes = parts.map(Number)
  return bytes.every((byte) => byte <= 255) && bytes[0] === 100 &&
    bytes[1]! >= 64 && bytes[1]! <= 127
}

export function browserOrigin(origin: string, local: boolean, tailscaleOrigin?: string) {
  const url = new URL(origin)
  if (url.origin !== origin || url.username || url.password)
    throw new Error('INVALID_BFF_ORIGIN')
  if (url.protocol === 'https:')
    return {
      origin,
      cookie: '__Host-bb_session',
      flags: '; Secure; HttpOnly; SameSite=Strict; Path=/',
    }
  if (
    local &&
    url.protocol === 'http:' &&
    (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      origin === tailscaleOrigin)
  )
    return {
      origin,
      cookie: 'bb_local_session',
      flags: '; HttpOnly; SameSite=Strict; Path=/',
    }
  throw new Error('HTTPS_ORIGIN_REQUIRED')
}

export function gatewayTransport(
  profile: string,
  origin: string,
  host: string,
  flag = 'false',
  tailscaleOrigin?: string,
) {
  if (flag !== 'false' && flag !== 'true')
    throw new Error('INVALID_LOCAL_HTTP_FLAG')
  const allow = flag === 'true'
  if (allow && profile !== 'local-demo')
    throw new Error('LOCAL_HTTP_REQUIRES_LOCAL_DEMO')
  if (tailscaleOrigin !== undefined && (
    !allow || !isTailscaleIPv4(host) || origin !== tailscaleOrigin ||
    new URL(origin).protocol !== 'http:'
  ))
    throw new Error('TAILSCALE_HTTP_BIND_REQUIRED')
  const localHttp = browserOrigin(origin, allow, tailscaleOrigin).cookie === 'bb_local_session'
  if (localHttp && tailscaleOrigin === undefined && !['127.0.0.1', '::1', 'localhost'].includes(host))
    throw new Error('LOOPBACK_REQUIRED')
  return localHttp
}
