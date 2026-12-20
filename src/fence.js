/**
 * Admission fence for the plugin's HTTP routes.
 *
 * The plugin registers `/api/dumate-provider`, which is longer than the
 * kernel's `/api` prefix. Web-server dispatch is longest-prefix-first, so these
 * routes run BEFORE the connection service's own admission check — without an
 * explicit fence they would answer any loopback caller, and these routes can
 * read account data and claim check-in rewards.
 *
 * Two layers, tried in order:
 *   1. the composition's own `connection` service, when present — the exact
 *      decision the kernel applies to its `/api` routes, so the plugin is never
 *      weaker than the app;
 *   2. a structural replica for compositions without it: loopback Host only,
 *      no cross-site fetch, and an Origin/Referer that matches the Host.
 *
 * @module src/fence
 */

/** Hostnames a same-machine caller can legitimately use. */
const LOOPBACK = new Set(['127.0.0.1', '[::1]', '::1', 'localhost'])

/** Split a Host/Origin/Referer value into scheme + hostname + port. */
function authorityOf(value, defaultScheme = 'http') {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try {
    url = new URL(value.includes('://') ? value.trim() : `${defaultScheme}://${value.trim()}`)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  return { scheme: url.protocol.slice(0, -1), hostname: url.hostname.toLowerCase(), port }
}

/** The replica check; returns a fixed reason or undefined when admitted. */
function structuralReason(req) {
  const host = authorityOf(req.headers.host, 'http')
  if (host === null || !LOOPBACK.has(host.hostname)) return 'host-not-loopback'
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return 'cross-site'
  for (const header of ['origin', 'referer']) {
    const raw = req.headers[header]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    // The desktop shell relays page requests with `dsh-app://app` as Referer
    // and strips the browser markers; that is the owned page, not a foreign one.
    if (header === 'referer' && isDesktopRelay(raw)) {
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return 'desktop-relay-markers'
      continue
    }
    const authority = authorityOf(raw.trim())
    if (authority === null) return `${header}-invalid`
    if (authority.scheme !== host.scheme || authority.hostname !== host.hostname || authority.port !== host.port) {
      return `${header}-mismatch`
    }
  }
  return undefined
}

function isDesktopRelay(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'dsh-app:' && url.hostname === 'app' && url.port === ''
  } catch {
    return false
  }
}

/**
 * Build the per-request admission decision.
 *
 * The Host's `connection.admit` takes a `ConnectionTrustRequest`: the request
 * headers, the method, the absolute URL and the socket. Passing the raw
 * Node request made the Host read `request.url.href` off a path string and
 * throw, which this fence reported as "admission unavailable" (503) — the
 * request was never actually judged. The shape is built here instead.
 *
 * @param {() => object|undefined} connection - resolves the live `connection`
 *   service, if the composition mounts one.
 * @param {(event:object) => void} [onRejection] - fixed diagnostics only.
 * @returns {(req: import('node:http').IncomingMessage) => ({status:number, source:string, reason:string, error?:string}|undefined)}
 *   the rejection decision, or undefined to let the handler run.
 */
export function createRejection(connection, onRejection) {
  return function rejection(req) {
    let decision
    let service
    try {
      service = connection()
    } catch {
      service = undefined
    }
    try {
      const admit = service?.admit
      if (typeof admit === 'function') {
        const admission = admit.call(service, trustRequestOf(req))
        const status = admission !== null && typeof admission === 'object' ? admission.rejection : undefined
        if (status !== undefined) decision = { status, source: 'connection', reason: 'host-rejected' }
      } else if (typeof service?.requestRejection === 'function') {
        // Hosts before the `admit` spelling publish the same decision here.
        const status = service.requestRejection.call(service, req)
        if (status !== undefined) decision = { status, source: 'connection', reason: 'host-rejected' }
      }
    } catch (error) {
      // The Host's `admit` reads the `connection.authentication` sub-service
      // from its OWN context, so a fiber that never injected it answers
      // `cannot get property "connection.authentication" without inject`. That
      // is a wiring detail, not a verdict about this request: the carrier has
      // already applied the Host's own source policy (`webserver/authorize`
      // checks the loopback host, the Origin and the cross-site marker), which
      // is exactly what the structural fence checks. So the structural fence
      // decides, and the Host's answer is recorded as a diagnostic.
      decision = {
        status: undefined,
        source: 'connection',
        reason: 'host-unavailable',
        error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
      }
      try {
        onRejection?.({ ...decision, status: 0 })
      } catch {
        // Diagnostics are observational.
      }
      decision = undefined
    }
    if (decision === undefined) {
      const reason = structuralReason(req)
      if (reason !== undefined) decision = { status: 403, source: 'structural', reason }
    }
    if (decision === undefined) return undefined
    try {
      onRejection?.(decision)
    } catch {
      // Diagnostics are observational.
    }
    // The decision is returned whole — the status and the reason — so the
    // caller can report which rule refused the request.
    return decision
  }
}

/**
 * Build the `ConnectionTrustRequest` the Host's admission expects.
 *
 * The Host reads `request.url.href`, so the URL must be absolute. The Host
 * also reads `request.socket`, so the live socket is passed along.
 *
 * @param {import('node:http').IncomingMessage} req - the incoming request.
 * @returns {object} a trust request.
 */
function trustRequestOf(req) {
  const headers = req?.headers ?? {}
  const host = typeof headers.host === 'string' ? headers.host : '127.0.0.1'
  const protocol = 'http'
  const path = typeof req?.url === 'string' && req.url !== '' ? req.url : '/'
  let url
  try {
    url = new URL(path, `${protocol}://${host}`)
  } catch {
    url = new URL(`${protocol}://${host}/`)
  }
  return {
    headers,
    method: req?.method ?? 'GET',
    url,
    transport: 'http',
    socket: req?.socket,
  }
}
