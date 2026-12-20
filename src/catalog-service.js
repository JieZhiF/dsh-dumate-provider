/**
 * The live model catalog, fetched once and shared.
 *
 * The cookie adapter and the settings API ask this service for the catalog
 * instead of reading a frozen constant. The service owns the fetch, the cache
 * and the refresh cadence, so both surfaces see one catalog and the gateway
 * is asked once, not once per picker render.
 *
 * @module src/catalog-service
 */
import { fallbackCatalog, fetchCatalog, REASONING_EFFORTS, supportsReasoning } from './catalog.js'

/** How long a fetched catalog stays fresh. */
const CATALOG_TTL_MS = 10 * 60 * 1000

/** How long a failed fetch is not retried. */
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000

export class CatalogService {
  /**
   * @param {object} [deps]
   * @param {{warn?:Function, info?:Function}} [deps.logger]
   */
  constructor(deps = {}) {
    this.logger = deps.logger ?? {}
    /** Injectable fetch, so tests can drive the cache without a gateway. */
    this.fetchCatalog = deps.fetchCatalog ?? fetchCatalog
    /**
     * @type {Array<object>} the current catalog rows.
     *
     * Seeded with the frozen catalog so a host with no account — or one whose
     * gateway is unreachable — still offers models in the picker. The live
     * catalog replaces it as soon as the gateway answers.
     */
    this.models = fallbackCatalog()
    /** @type {number} when the catalog was last fetched successfully. */
    this.fetchedAt = 0
    /** @type {boolean} whether the gateway has answered with a catalog. */
    this.fetched = false
    /** @type {number} when the last fetch attempt happened, successful or not. */
    this.lastAttemptAt = 0
    /** @type {string} the last failure, kept for diagnostics. */
    this.lastError = ''
    this.refreshing = null
  }

  /**
   * The current catalog, fetched when it is missing or stale.
   *
   * @param {string} token - the gateway bearer token.
   * @param {object} [options]
   * @param {boolean} [options.force] - ignore the freshness window.
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<Array<object>>} the catalog rows.
   */
  async list(token, options = {}) {
    // `fetched` distinguishes a catalog the gateway answered from the seeded
    // fallback: the fallback is non-empty, so a plain length check would
    // treat it as fresh and never ask the gateway.
    const fresh = this.fetched && Date.now() - this.fetchedAt < CATALOG_TTL_MS
    if (fresh && options.force !== true) return this.models
    // A failed attempt must not be retried on every request: without this the
    // adapter would ask the gateway again on each chat call, each with the
    // catalog's own timeout.
    if (options.force !== true && Date.now() - this.lastAttemptAt < RETRY_AFTER_FAILURE_MS) {
      return this.models
    }
    if (this.refreshing !== null) return this.refreshing
    this.refreshing = this.#refresh(token, options.signal)
      .finally(() => { this.refreshing = null })
    return this.refreshing
  }

  async #refresh(token, signal) {
    this.lastAttemptAt = Date.now()
    const result = await this.fetchCatalog(token, { signal })
    // An empty list is not an answer: the upstream returning zero models is a
    // gateway hiccup, and adopting it would empty the model picker.
    if (!result.ok || result.models.length === 0) {
      this.lastError = result.error ?? 'model catalog unavailable'
      this.logger.warn?.(`dumate-provider: ${this.lastError}`)
      // Keep the last good catalog: a transient gateway outage must not empty
      // the picker. Only a host that never reached the gateway falls back.
      if (this.models.length === 0) this.models = fallbackCatalog()
      return this.models
    }
    this.models = result.models
    this.fetchedAt = Date.now()
    this.fetched = true
    this.lastError = ''
    this.logger.info?.(`dumate-provider: catalog refreshed, ${this.models.length} models`)
    return this.models
  }

  /**
   * One catalog row by id.
   *
   * @param {string} id - the model id.
   * @returns {object|undefined} the row, when known.
   */
  find(id) {
    return this.models.find(entry => entry.id === id)
  }

  /**
   * The reasoning ladder one model offers.
   *
   * The gateway names the levels a model accepts; the shared vocabulary
   * labels them. A model that accepts an effort but names no levels gets the
   * standard three.
   *
   * @param {object} entry - a catalog row.
   * @returns {Array<object>} the effort options, empty when the model has none.
   */
  effortsOf(entry) {
    if (!supportsReasoning(entry)) return []
    const levels = Array.isArray(entry?.levels) ? entry.levels : []
    const accepted = levels.length > 0 ? levels : ['low', 'medium', 'high']
    // `off` is the plugin's own entry: the upstream ladder lists the strengths
    // a model can think at, and turning thinking off is expressed by the
    // request, not by a level. It is offered on every model that thinks.
    return REASONING_EFFORTS.filter(effort => effort.id === 'off' || accepted.includes(effort.id))
  }

  /**
   * The effort a model starts on when the caller names none.
   *
   * The upstream names it (`thinking.default_effort`); the harness applies it
   * through `reasoning.defaultEffort`. A model whose named default is not in
   * its own ladder falls back to the ladder's first entry — the same rule the
   * official desktop client uses.
   *
   * @param {object} entry - a catalog row.
   * @returns {string|undefined} the default effort id, when the model has one.
   */
  defaultEffortOf(entry) {
    if (!supportsReasoning(entry)) return undefined
    const levels = Array.isArray(entry?.levels) ? entry.levels : []
    const accepted = levels.length > 0 ? levels : ['low', 'medium', 'high']
    const named = typeof entry?.defaultEffort === 'string' ? entry.defaultEffort : ''
    if (named !== '' && accepted.includes(named)) return named
    return accepted[0]
  }
}
