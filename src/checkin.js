/**
 * Daily check-in: the manual action, the Beijing-time due check, and the
 * bounded record of what happened.
 *
 * The claim endpoint is idempotent (a second call on the same day returns the
 * same verdict without adding points), so the scheduler does not have to be
 * perfect — it has to be *safe to run often*, which is why it ticks every
 * minute and asks "has today's wall-clock time passed and is today still
 * unclaimed" instead of computing a one-shot timeout.
 *
 * @module src/checkin
 */
import { claimCheckin, checkinStatus } from './api.js'
import { beijingDate, beijingMinutes, parseClock } from './util.js'

/** How long a failed automatic attempt waits before retrying. */
const RETRY_AFTER_FAILURE_MS = 30 * 60 * 1000

/**
 * The daily grant the upstream describes, split by the client that claims it.
 *
 * Measured 2026-12-13 against `loginBonusInfo`: the upstream's own
 * `entranceText` says "每日签到双端领 500 积分" and its `issuedToast` says
 * "今日已领取 200 积分，前往 PC 端可再领取 300 积分". The grant is therefore
 * 500 points a day, of which the mobile/web side takes 200 and the PC side
 * takes the remaining 300. The plugin claims through the PC console host, so
 * it can collect the full 500 — and the fallback below keeps the number
 * honest when the upstream stops naming it.
 */
const DAILY_GRANT_TOTAL = 500
const WEB_SIDE_GRANT = 200

/** Give the button a friendlier message than the raw upstream string. */
function explain(result) {
  if (result.ok) return '签到成功 / checked in'
  if (result.expired === true) return 'Cookie 已过期，请重新登录 / cookie expired, sign in again'
  return result.error ?? '签到失败 / check-in failed'
}

/**
 * How many points the upstream says are still on the table today.
 *
 * The upstream names the amounts in prose, so the numbers are read out of
 * that prose rather than assumed.
 *
 * The upstream splits the daily grant between the two clients: "今日已领取
 * 200 积分，前往 PC 端可再领取 300 积分" — 200 taken by this side, 300 still
 * on the table for the PC side, 500 in total. So the remaining amount is the
 * one the upstream calls "可再领取", NOT the total minus what was taken:
 * subtracting the two numbers of the same sentence would report 300 as
 * remaining forever, even after the PC side claimed its share.
 *
 * @param {{entranceText?:string, issuedToast?:string}} status
 * @returns {{total:number, remaining:number}}
 */
function grantProgress(status) {
  const entrance = String(status?.entranceText ?? '')
  const toast = String(status?.issuedToast ?? '')
  const totalMatch = /领\s*(\d+)\s*积分/.exec(entrance)
  const total = totalMatch !== null ? Number(totalMatch[1]) : DAILY_GRANT_TOTAL
  // The toast names what is still available ("可再领取 300 积分").
  const remainingMatch = /可再领取\s*(\d+)\s*积分/.exec(toast)
  if (remainingMatch !== null) {
    return { total, remaining: Number(remainingMatch[1]) }
  }
  // No "可再领取" clause: the toast only says what this side took, so the
  // remainder is the total minus that.
  const takenMatch = /已领取\s*(\d+)\s*积分/.exec(toast)
  const taken = takenMatch !== null ? Number(takenMatch[1]) : WEB_SIDE_GRANT
  return { total, remaining: Math.max(0, total - taken) }
}

export class CheckinService {
  /**
   * @param {object} options
   * @param {import('./store.js').Store} options.store
   * @param {{info?:Function, warn?:Function}} [options.logger]
   * @param {(account:object) => Promise<object>} [options.afterCheckin] - called after a successful claim (balance refresh).
   */
  constructor(options) {
    this.store = options.store
    this.logger = options.logger ?? {}
    this.afterCheckin = options.afterCheckin
    // The two web calls are injectable so the state machine can be tested
    // without a live cookie. Defaults are the real endpoints.
    this.api = { checkinStatus, claimCheckin, ...(options.api ?? {}) }
    this.running = new Set()
  }

  /** Cached status for one account (from the last call, never fetched here). */
  status(account) {
    return account.checkin ?? { date: '', ok: false, points: 0, at: 0 }
  }

  /**
   * Read today's state from the service.
   *
   * @returns {Promise<{ok:boolean, todayDone:boolean, streak:number, totalPoints:number, error?:string, expired?:boolean}>}
   */
  async inspect(account) {
    const status = await this.api.checkinStatus(account)
    if (!status.ok) return { ok: false, todayDone: false, streak: 0, totalPoints: 0, error: status.error, expired: status.expired }
    const grant = grantProgress(status)
    this.store.update(state => {
      const stored = state.accounts.find(entry => entry.id === account.id)
      if (stored === undefined) return
      stored.checkin = {
        ...stored.checkin,
        date: beijingDate(),
        done: status.todayDone,
        streak: status.streak,
        totalPoints: status.totalPoints,
        dailyGrant: grant.total,
        dailyRemaining: grant.remaining,
        days: Array.isArray(status.signInDays) ? status.signInDays.slice(-40) : stored.checkin?.days ?? [],
        checkedAt: Date.now(),
      }
    })
    return {
      ok: true,
      todayDone: status.todayDone,
      streak: status.streak,
      totalPoints: status.totalPoints,
      issuedToast: status.issuedToast,
      entranceText: status.entranceText,
      dailyGrant: grant.total,
      dailyRemaining: grant.remaining,
    }
  }

  /**
   * Claim today's bonus for one account.
   *
   * The claim endpoint is idempotent-but-always-successful: a second POST on
   * the same day answers `success` without adding points. So the claim
   * response alone can never decide "did I just earn points". We read the
   * live status first and only POST when it says today is NOT claimed yet.
   *
   * `force` (the manual button) re-reads live status instead of trusting the
   * cache — a stale cached "not yet" gets corrected — but it does NOT bypass
   * a live "already done" verdict, because there is nothing left to claim.
   *
   * @param {object} account
   * @param {{force?:boolean}} [options]
   */
  async run(account, options = {}) {
    if (this.running.has(account.id)) return { ok: false, skipped: true, message: '签到正在进行 / check-in already running' }
    this.running.add(account.id)
    try {
      const status = await this.api.checkinStatus(account)
      if (!status.ok) {
        const message = explain(status)
        this.#record(account, { ok: false, message })
        return { ok: false, message, error: status.error, expired: status.expired }
      }
      // Live status says today is claimed: never POST again — the endpoint
      // would answer "success" and fake a second grant. Report the honest
      // verdict, passing through the upstream toast when it reads as "done".
      if (status.todayDone === true) {
        this.#storeStatus(account, status)
        const toast = status.issuedToast ?? ''
        const grant = grantProgress(status)
        const message = /已领取|已签到|already/i.test(toast)
          ? toast
          : `今日已签到（${grant.total} 积分） / already checked in today`
        return { ok: true, already: true, points: 0, streak: status.streak, message, dailyGrant: grant.total, dailyRemaining: grant.remaining }
      }
      const before = status.totalPoints
      const claim = await this.api.claimCheckin(account)
      if (!claim.ok) {
        const message = explain(claim)
        this.#record(account, { ok: false, message })
        return { ok: false, message, error: claim.error, expired: claim.expired }
      }
      // Re-read: the claim response carries no total. `totalPoints` is the
      // cumulative grant counter (it only ever rises, chat consumption never
      // touches it), so the delta between the two status reads is what this
      // claim earned. Two fallbacks cover a lagging counter: the day flip
      // (not-done → done) proves the claim registered, and the upstream toast
      // names the granted number.
      const after = await this.api.checkinStatus(account)
      const counterDelta = after.ok ? Math.max(0, after.totalPoints - before) : 0
      const flipped = after.ok === true && after.todayDone === true && status.todayDone !== true
      const toastPoints = Number((/已领取\s*(\d+)/.exec(after.issuedToast ?? '') ?? [])[1] ?? 0)
      const points = counterDelta > 0 ? counterDelta : (flipped ? toastPoints : 0)
      const granted = counterDelta > 0 || flipped
      const grant = grantProgress(after.ok ? after : status)
      this.#storeStatus(account, after.ok ? after : status, { points, claimed: granted, dailyGrant: grant.total, dailyRemaining: grant.remaining })
      const message = granted
        ? (points > 0
            ? `签到成功，+${points} 积分 / checked in, +${points}`
            : '签到成功，积分稍后到账 / checked in, points pending')
        : '签到已提交，但未检测到积分到账 / claimed, no points detected yet'
      this.logger.info?.(`dumate-provider: ${account.name} ${message}`)
      if (this.afterCheckin !== undefined) {
        void this.afterCheckin(account).catch(() => {})
      }
      return { ok: true, already: false, granted, points, streak: after.ok ? after.streak : status.streak, message }
    } catch (error) {
      const message = error?.message ?? String(error)
      this.#record(account, { ok: false, message })
      return { ok: false, message }
    } finally {
      this.running.delete(account.id)
    }
  }

  /**
   * Whether the automatic run is owed right now.
   *
   * @param {object} account
   * @param {number} [at] - instant to evaluate (tests pass their own clock).
   */
  due(account, at = Date.now()) {
    const settings = this.store.settings()
    if (settings.autoCheckin !== true) return false
    if (account.enabled === false || account.cookie === '') return false
    const clock = parseClock(settings.checkinTime) ?? { hour: 9, minute: 17 }
    if (beijingMinutes(at) < clock.hour * 60 + clock.minute) return false
    const today = beijingDate(at)
    const state = account.checkin ?? {}
    // Already claimed or already attempted successfully today.
    if (state.date === today && state.attempted === true) return false
    // A failed attempt retries, but not on every tick: a dead cookie would
    // otherwise hammer the endpoint once a minute until the user notices.
    if (state.date === today && state.attempted === false && Number.isFinite(state.failedAt) && at - state.failedAt < RETRY_AFTER_FAILURE_MS) {
      return false
    }
    return true
  }

  /** Claim for every enabled account whose automatic run is due. */
  async runDue(at = Date.now()) {
    const results = []
    for (const account of this.store.accounts()) {
      if (!this.due(account, at)) continue
      results.push({ accountId: account.id, ...(await this.run(account)) })
    }
    return results
  }

  #storeStatus(account, status, extra = {}) {
    this.store.update(state => {
      const stored = state.accounts.find(entry => entry.id === account.id)
      if (stored === undefined) return
      stored.checkin = {
        ...stored.checkin,
        date: beijingDate(),
        done: status.todayDone === true || extra.claimed === true,
        attempted: true,
        ok: true,
        points: extra.points ?? stored.checkin?.points ?? 0,
        streak: status.streak ?? 0,
        totalPoints: status.totalPoints ?? stored.checkin?.totalPoints ?? 0,
        dailyGrant: extra.dailyGrant ?? stored.checkin?.dailyGrant ?? DAILY_GRANT_TOTAL,
        dailyRemaining: extra.dailyRemaining ?? stored.checkin?.dailyRemaining ?? 0,
        issuedToast: status.issuedToast ?? '',
        // The upstream day list is the real check-in history: it covers days
        // claimed before this plugin existed (web console, PC client, other
        // tools), so the settings page can show a record instead of a blank.
        days: Array.isArray(status.signInDays) ? status.signInDays.slice(-40) : stored.checkin?.days ?? [],
        at: Date.now(),
      }
      // A successful claim is an event worth logging; a repeated button click
      // that found today already claimed is not, or the log would fill with
      // no-ops and bury the real grants.
      if (extra.claimed === true) {
        state.runs.push({
          at: Date.now(),
          accountId: account.id,
          name: account.name,
          ok: true,
          message: extra.points > 0 ? `签到成功 +${extra.points} 积分` : '签到成功（积分待入账）',
        })
      }
    })
  }

  #record(account, outcome) {
    this.store.update(state => {
      const stored = state.accounts.find(entry => entry.id === account.id)
      if (stored !== undefined) {
        // `attempted: false` keeps the scheduler eligible: a transient failure
        // (network, 5xx) must be retried later the same day.
        stored.checkin = {
          ...stored.checkin,
          date: beijingDate(),
          attempted: outcome.ok === true,
          ok: outcome.ok === true,
          failedAt: outcome.ok === true ? 0 : Date.now(),
          at: Date.now(),
        }
      }
      state.runs.push({ at: Date.now(), accountId: account.id, name: account.name, ok: outcome.ok === true, message: outcome.message })
    })
  }
}
