/**
 * The DuMate provider adapter.
 *
 * Written against the harness adapter contract structurally — an object with
 * `providerInfo`, `listModels`, `resolveModel`, `prepareCall` and `stream` —
 * rather than by subclassing a version-pinned base class. That is deliberate:
 * this plugin must mount on both the 0.2.1 and 0.2.2 host lines, and a
 * structural implementation cannot break because a base class moved.
 *
 * Account failover happens here, before the first token reaches the caller.
 * Once a chunk has been handed over the answer belongs to the session, so a
 * later upstream failure is reported rather than retried on another account.
 *
 * @module src/adapter
 */
import { CHAT_BASE, CHAT_PATH, PROVIDER_NAME, USER_AGENT } from './constants.js'
import { openStream } from './http.js'
import { BlockWriter, IMAGE_BUDGET, REQUEST_IMAGE_MAX_BYTES, buildBody, finishReasonOf, mapUsage, prepareRequestImages, readSse } from './wire.js'

/** Default output ceiling when a catalog row is missing. */
const FALLBACK_MAX_TOKENS = 32_768

/** Context the catalog does not describe. */
const FALLBACK_CONTEXT = 200_000

/** One classified transport / provider failure. */
export class DumateError extends Error {
  constructor(message, { code = 'UPSTREAM', status = 0, retryable = false } = {}) {
    super(message)
    this.name = 'DumateError'
    this.code = code
    this.status = status
    this.retryable = retryable
  }
}

/** Turn an HTTP status into the failure shape the harness understands. */
export function classifyStatus(status, body) {
  const detail = typeof body === 'string' && body !== '' ? body.slice(0, 300) : ''
  // A 403 can mean "this account may not call this model", not an expired
  // cookie. The gateway says `model_access_denied` for that case; treating it
  // as AUTH parked a healthy account for the full cooldown. It is a per-model
  // permission failure, so it must not mark the account or invalidate its
  // token.
  if (status === 403 && /model_access_denied/i.test(detail)) {
    return new DumateError(
      '搭子网关拒绝了这个模型 (HTTP 403 model_access_denied)：当前账号没有该模型的权限，换一个模型即可',
      { code: 'MODEL_DENIED', status, retryable: false },
    )
  }
  if (status === 401 || status === 403) {
    return new DumateError(`搭子网关拒绝了登录凭证 (HTTP ${status})：Cookie 可能已过期，请在设置页重新登录`, { code: 'AUTH', status, retryable: false })
  }
  if (status === 429) {
    return new DumateError(`搭子网关限流 (HTTP 429)${detail === '' ? '' : `：${detail}`}`, { code: 'RATE_LIMIT', status, retryable: true })
  }
  if (status >= 500) {
    return new DumateError(`搭子网关故障 (HTTP ${status})${detail === '' ? '' : `：${detail}`}`, { code: 'SERVER', status, retryable: true })
  }
  return new DumateError(`搭子网关拒绝请求 (HTTP ${status})${detail === '' ? '' : `：${detail}`}`, { code: 'INVALID_REQUEST', status, retryable: false })
}

export class DumateAdapter {
  /**
   * @param {object} options
   * @param {import('./store.js').Store} options.store
   * @param {import('./auth.js').TokenPool} options.tokens
   * @param {import('./pool.js').AccountPool} options.pool
   * @param {import('./usage.js').UsageTracker} [options.usage]
   * @param {() => ({readImageRequest?:Function, imageLimits?:object}|undefined)} [options.attachments]
   * @param {import('./catalog-service.js').CatalogService} [options.catalog]
   * @param {{info?:Function, warn?:Function}} [options.logger]
   */
  constructor(options) {
    this.store = options.store
    this.tokens = options.tokens
    this.pool = options.pool
    this.usage = options.usage
    this.attachments = options.attachments
    this.catalog = options.catalog
    this.logger = options.logger ?? {}
  }

  /** Adapter contract: one route, one display name. */
  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  /**
   * Retry policy for this route.
   *
   * `registerAdapter` calls this unconditionally and falls back to the normal
   * defaults when it answers `undefined`. Account failover already happens
   * inside `stream`, so the harness should not retry a failed stream on its
   * own: returning `undefined` keeps the standard policy, which is what every
   * provider without a special budget wants.
   */
  providerRetryPolicy(_provider) {
    return undefined
  }

  /** No provider-side image pricing contract on this lane. */
  imageRequestPricing(_provider, _model) {
    return undefined
  }

  /** Clamp each request image to the route's per-image byte budget. */
  imageRequestTarget(_provider, _model, image) {
    return {
      width: image?.width,
      height: image?.height,
      maxBytes: Math.min(image?.bytes ?? REQUEST_IMAGE_MAX_BYTES, REQUEST_IMAGE_MAX_BYTES),
    }
  }

  /**
   * Advertised catalog. A model the user switched off is absent here, which is
   * the whole filtering mechanism: the picker lists exactly this array.
   */
  async listModels(provider) {
    const rows = await this.#catalogRows()
    const enabled = new Set(this.store.enabledModels(rows))
    return rows.filter(entry => enabled.has(entry.id)).map(entry => ({
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: entry.vision ? ['text', 'image'] : ['text'],
    }))
  }

  /** Full metadata for one exact model. */
  async resolveModel(provider, model) {
    const rows = await this.#catalogRows()
    const entry = rows.find(row => row.id === model)
    if (entry === undefined) {
      return {
        provider,
        id: model,
        name: model,
        context: { contextWindow: FALLBACK_CONTEXT },
        defaultMaxTokens: FALLBACK_MAX_TOKENS,
      }
    }
    return {
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: entry.vision ? ['text', 'image'] : ['text'],
      context: { contextWindow: entry.context },
      defaultMaxTokens: Math.min(entry.maxOutput, FALLBACK_MAX_TOKENS),
      ...(this.#effortsOf(entry).length > 0
        ? {
            reasoning: {
              efforts: this.#effortsOf(entry),
              // The upstream names the effort a model starts on; the harness
              // applies it when the caller names none.
              ...(this.#defaultEffortOf(entry) === undefined ? {} : { defaultEffort: this.#defaultEffortOf(entry) }),
            },
          }
        : {}),
    }
  }

  /**
   * The live catalog rows, fetched when the gateway can be reached.
   *
   * @returns {Promise<Array<object>>} catalog rows.
   */
  async #catalogRows() {
    if (this.catalog === undefined) return []
    // Any account with a cookie will do: the catalog is a public listing, not
    // a per-account quota, and a parked account must not empty the picker.
    const account = this.pool.pick({}) ?? this.store.accounts().find(entry => entry.cookie !== '')
    if (account === undefined) return this.catalog.models
    const token = await this.tokens.token(account.id, account.cookie)
    if (!token.ok) return this.catalog.models
    return this.catalog.list(token.token)
  }

  /**
   * The reasoning ladder one model offers.
   *
   * @param {object} entry - a catalog row.
   * @returns {Array<object>} the effort options, empty when the model has none.
   */
  #effortsOf(entry) {
    if (this.catalog === undefined) return []
    return this.catalog.effortsOf(entry)
  }

  /**
   * The effort this model starts on.
   *
   * @param {object} entry - a catalog row.
   * @returns {string|undefined} the default effort id, when the model has one.
   */
  #defaultEffortOf(entry) {
    if (this.catalog === undefined) return undefined
    return this.catalog.defaultEffortOf(entry)
  }

  /** Bind metadata and dispatch to one generation, as the contract asks. */
  async prepareCall(provider, model) {
    const rows = await this.#catalogRows()
    const entry = rows.find(row => row.id === model) ?? null
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream({ ...options, provider, model }),
    }
  }

  /**
   * Stream one call, failing over between accounts only while nothing has been
   * yielded yet.
   */
  async *stream(options) {
    const rows = await this.#catalogRows()
    const entry = rows.find(row => row.id === options.model) ?? null
    const images = entry?.vision === true
      ? await prepareRequestImages(options.messages, this.attachments?.(), IMAGE_BUDGET, options.signal, this.logger)
      : undefined
    const callOptions = images === undefined ? options : { ...options, images }
    const sessionId = options.sessionId
    this.usage?.turnStart(sessionId)
    const tried = new Set()
    let attempts = 0
    let lastError
    while (attempts < Math.max(1, Math.min(3, this.pool.ready().length))) {
      if (options.signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
        return
      }
      const account = this.pool.pick({ exclude: tried })
      if (account === undefined) break
      attempts += 1
      tried.add(account.id)

      const token = await this.tokens.token(account.id, account.cookie)
      if (!token.ok) {
        lastError = new DumateError(token.error ?? '无法获取搭子 token', { code: token.expired === true ? 'AUTH' : 'TRANSPORT', retryable: token.expired !== true })
        this.pool.markFailure(account.id, { message: lastError.message, auth: token.expired === true })
        continue
      }

      const iterator = this.#call(callOptions, entry, account, token.token)[Symbol.asyncIterator]()
      let first
      try {
        first = await iterator.next()
      } catch (error) {
        // Nothing was handed over yet, so this account may be swapped out.
        const failure = this.#classify(error)
        if (failure.code === 'MODEL_DENIED') {
          // This account cannot see the model; another one might. Do not
          // park it (the cookie is fine) and let the loop try the next
          // account.
          lastError = failure
          continue
        }
        this.pool.markFailure(account.id, { message: failure.message, status: failure.status, auth: failure.code === 'AUTH' })
        if (failure.code === 'AUTH') this.tokens.invalidate(account.id)
        lastError = failure
        continue
      }
      if (first.done === true) return
      yield first.value
      try {
        for (;;) {
          if (options.signal?.aborted === true) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
            return
          }
          const step = await iterator.next()
          if (step.done === true) break
          yield step.value
        }
      } catch (error) {
        const failure = this.#classify(error)
        if (failure.code !== 'MODEL_DENIED') {
          this.pool.markFailure(account.id, { message: failure.message, status: failure.status, auth: failure.code === 'AUTH' })
        }
        // A broken stream was still billed for what it generated; fold the
        // charges before reporting the failure.
        void this.usage?.turnEnd(account, sessionId).catch(() => {})
        throw failure
      }
      this.pool.markSuccess(account.id)
      // Fold this turn's charges into the session total. Best effort and
      // never awaited: the answer already belongs to the caller.
      void this.usage?.turnEnd(account, sessionId).catch(() => {})
      this.store.update(state => {
        const stored = state.accounts.find(candidate => candidate.id === account.id)
        if (stored !== undefined) {
          stored.lastOkAt = Date.now()
          stored.lastError = ''
        }
      })
      return
    }

    if (lastError !== undefined) throw lastError
    // Nothing was ever picked and nothing failed: distinguish "there is no
    // account to use" from "the accounts exist but are parked", because the
    // advice is different — the first needs a cookie, the second needs a
    // minute, or the cooldown setting turned down to 0.
    const configured = this.store.accounts().filter(account => account.enabled !== false && account.cookie !== '')
    if (configured.length === 0) {
      throw new DumateError(
        '没有可用的搭子账号：请到「设置 → 百度搭子」粘贴 Cookie 或启用账号',
        { code: 'NO_ACCOUNT', retryable: false },
      )
    }
    const cooling = configured
      .map(account => ({ account, until: this.pool.cooldownUntil(account.id) }))
      .filter(entry => entry.until > 0)
    if (cooling.length > 0) {
      const seconds = Math.max(1, Math.ceil(Math.min(...cooling.map(entry => entry.until - Date.now())) / 1000))
      const reason = cooling[0].account.lastError || this.pool.view()[cooling[0].account.id]?.reason || '上游暂时失败'
      throw new DumateError(
        `搭子账号全部在冷却中，约 ${seconds} 秒后自动恢复（最近原因：${reason}）。可稍后重试，或在「设置 → 百度搭子」把冷却时间调小/设为 0 关闭`,
        { code: 'COOLING', retryable: true },
      )
    }
    throw new DumateError('所有搭子账号暂时都不可用，请稍后重试', { code: 'NO_ACCOUNT', retryable: true })
  }

  /** Normalize any thrown value into the classified failure shape. */
  #classify(error) {
    if (error instanceof DumateError) return error
    const status = Number.isFinite(error?.status) ? error.status : 0
    const message = typeof error?.message === 'string' && error.message !== '' ? error.message : String(error)
    if (status !== 0) return classifyStatus(status, error?.body)
    return new DumateError(`连接搭子网关失败：${message}`, { code: 'TRANSPORT', status: 0, retryable: true })
  }

  /**
   * One account's turn: token in hand, open the SSE stream and translate it.
   *
   * Throws before yielding anything when the request is refused, which is what
   * lets the caller fail over; throws after yielding only for a genuine
   * mid-stream failure, which the caller reports.
   */
  async *#call(options, entry, account, token) {
    const body = buildBody(options, entry)
    const payload = JSON.stringify(body)
    let response
    try {
      response = await openStream(`${CHAT_BASE}${CHAT_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'user-agent': USER_AGENT,
          // The first-party client sends these; mirroring it is the least
          // surprising thing the gateway can see.
          'x-dumate-client-type': 'web',
          'x-dumate-account-id': 'global',
        },
        body: payload,
        timeoutMs: 300_000,
        signal: options.signal,
      })
    } catch (error) {
      throw this.#classify(error)
    }

    const writer = new BlockWriter()
    let usage
    let finishReason
    try {
      for await (const event of readSse(response, options.signal)) {
        if (event.done === true) break
        let frame
        try {
          frame = JSON.parse(event.data)
        } catch {
          continue
        }
        if (frame?.error !== undefined) {
          const message = typeof frame.error === 'string' ? frame.error : frame.error?.message ?? JSON.stringify(frame.error)
          throw new DumateError(`搭子网关返回错误：${String(message).slice(0, 300)}`, { code: 'UPSTREAM', retryable: true })
        }
        const choice = Array.isArray(frame?.choices) ? frame.choices[0] : undefined
        if (choice !== undefined && choice !== null) {
          const delta = choice.delta ?? {}
          if (typeof delta.reasoning_content === 'string') writer.reasoning(delta.reasoning_content)
          else if (typeof delta.reasoning === 'string') writer.reasoning(delta.reasoning)
          if (typeof delta.content === 'string') writer.text(delta.content)
          if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) writer.tool(call)
          if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason
        }
        if (frame?.usage !== undefined && frame.usage !== null) usage = frame.usage
        for (const chunk of writer.drain()) yield chunk
      }
    } finally {
      response.destroy()
    }

    writer.closeAll()
    for (const chunk of writer.drain()) yield chunk
    const mapped = mapUsage(usage)
    if (mapped !== undefined) yield { type: 'usage', usage: mapped }
    yield {
      type: 'finish',
      reason: writer.sawToolCall ? { kind: 'tool-calls' } : finishReasonOf(finishReason, false, writer.sawText),
    }
  }
}
