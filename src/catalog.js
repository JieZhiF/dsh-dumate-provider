/**
 * Live model catalog from the DuMate gateway.
 *
 * The catalog used to be a frozen constant list, measured on 2026-11-17. By
 * 2026-12-13 the gateway served 58 models — seven of them the new `BG-*`
 * family — and the frozen list had drifted on three axes at once: models that
 * no longer exist were still offered, models that appeared were missing, and
 * the capability flags were wrong (the frozen list had `kimi-k3` as
 * text+image while the gateway says text+image+video).
 *
 * The gateway's own answer is the only authority that stays current, so the
 * catalog is fetched from it and the frozen list survives only as the fallback
 * for a host that cannot be reached.
 *
 * @module src/catalog
 */
import { CHAT_BASE, MODELS as FALLBACK_MODELS } from './constants.js'
import { requestText } from './http.js'

/** Path of the gateway's model list. */
export const MODELS_PATH = '/gateway/apis/v1/models'

/**
 * Model ids that are internal plumbing, not chat models a user should pick.
 *
 * Measured 2026-12-13 against the live gateway: the list mixes real chat
 * models with routing helpers, task-specific models and test entries.
 */
const INTERNAL_PATTERNS = [
  /^llm-mock$/,
  /^model-(routing|routing2|routing3|coding-routing|coding-routing2|followup|reason-summary|wiki|tm-)/,
  /^model-(artifact-validate|ppt-validate|meeting-notes)$/,
  /^model-aiassist$/,
  /^model-gui-use$/,
  /^dumate-image/,
  /^qianfan-ocr$/,
  /^qwen3-(embedding|reranker)/,
  /^tmp\d+-/,
]

/** Whether one id is internal plumbing rather than a user-selectable model. */
export function isInternalModel(id) {
  const name = String(id ?? '')
  return INTERNAL_PATTERNS.some(pattern => pattern.test(name))
}

/**
 * The reasoning-effort ladder the gateway honors.
 *
 * The gateway states it per model: `thinking.mode` is `never` (no thinking
 * knob), `always` (thinking is on, no knob) or `switchable` (the effort can
 * be chosen). Only a `switchable` model gets the menu — the frozen list's
 * hand-written whitelist disagreed with the gateway on several models.
 *
 * The vocabulary is the upstream's own: `low` / `medium` / `high`. The
 * previous plugin offered `off` and `max`, which the gateway does not know —
 * it silently ignored them, so the menu was a lie. The levels a specific
 * model accepts are read from the upstream (`thinking.levels`); this list is
 * the shared vocabulary the picker labels.
 */
export const REASONING_EFFORTS = [
  { id: 'off', name: 'Off', description: 'Answer directly without reasoning. For simple tasks.' },
  { id: 'low', name: 'Low', description: 'Light reasoning. The fastest of the three.' },
  { id: 'medium', name: 'Medium', description: 'The balanced default for most tasks.' },
  { id: 'high', name: 'High', description: 'The largest reasoning budget for the hardest tasks.' },
]

/**
 * Whether one catalog row honors a chosen reasoning effort.
 *
 * `switchable` means the effort can be chosen; `always` means thinking is on
 * at a fixed strength — the upstream names levels for it, but it is not a
 * choice the picker should offer. `never` means no thinking at all.
 *
 * @param {object} entry - a catalog row.
 * @returns {boolean} true when the effort can be chosen for this model.
 */
export function supportsReasoning(entry) {
  return entry?.thinking === 'switchable'
}

/**
 * Read the upstream catalog payload.
 *
 * @param {string} token - the gateway bearer token.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {string} [options.base] - origin override, for a loopback test server.
 * @returns {Promise<{ok:boolean, models?:Array<object>, error?:string}>}
 */
export async function fetchCatalog(token, options = {}) {
  const base = typeof options.base === 'string' && options.base !== '' ? options.base : CHAT_BASE
  const result = await requestText(`${base}${MODELS_PATH}`, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'user-agent': 'deepseek-harness/0.3.0 (+https://github.com/deepseek-ai/deepseek-harness)',
    },
    timeoutMs: 20_000,
    signal: options.signal,
  })
  if (result.status !== 200) {
    return { ok: false, error: `model catalog: HTTP ${result.status}` }
  }
  const rows = Array.isArray(result.json?.data) ? result.json.data : null
  if (rows === null) return { ok: false, error: 'model catalog: unexpected payload' }
  const models = rows
    .filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
    .filter(row => !isInternalModel(row.id))
    .map(row => toCatalogEntry(row))
  return { ok: true, models }
}

/**
 * Project one upstream row onto the harness catalog shape.
 *
 * The gateway states the limits and the modalities; both are taken verbatim so
 * the picker shows what the model can really do. `vision` stays true for any
 * row that accepts an image, and `video` is carried alongside it because the
 * gateway distinguishes rows that take video too.
 *
 * @param {object} row - one upstream model row.
 * @returns {object} a catalog entry.
 */
export function toCatalogEntry(row) {
  const inputs = Array.isArray(row?.modalities?.input) ? row.modalities.input : []
  const context = Number.isFinite(row?.limit?.input) ? row.limit.input : 200_000
  const maxOutput = Number.isFinite(row?.limit?.output) ? row.limit.output : 32_768
  const mode = typeof row?.thinking?.mode === 'string' ? row.thinking.mode : 'never'
  const levels = Array.isArray(row?.thinking?.levels) ? row.thinking.levels.filter(level => typeof level === 'string') : []
  return {
    id: row.id,
    name: row.id,
    context,
    maxOutput,
    vision: inputs.includes('image'),
    video: inputs.includes('video'),
    /** `never` | `always` | `switchable` — the gateway's own reasoning mode. */
    thinking: mode,
    /** The effort ids this model accepts; empty when the gateway names none. */
    levels,
    /** The upstream's default effort, when it names one. */
    defaultEffort: typeof row?.thinking?.default_effort === 'string' ? row.thinking.default_effort : '',
    inputs: inputs.join('+'),
  }
}

/**
 * The frozen list, projected onto the same shape.
 *
 * Used only when the gateway cannot be reached, so a temporary outage
 * degrades to yesterday's catalog instead of an empty picker.
 *
 * @returns {Array<object>} catalog entries.
 */
export function fallbackCatalog() {
  return FALLBACK_MODELS.map(entry => ({
    ...entry,
    video: false,
    thinking: 'never',
    levels: [],
    defaultEffort: '',
    inputs: entry.vision === true ? 'text+image' : 'text',
  }))
}
