/**
 * Timer-service compatibility across DSH lines.
 *
 * DSH 0.4 moved the Timer service from the `timer` key to `std:timer`. A
 * plugin injecting only one spelling never activates on the other host line,
 * so bind both and run the setup once, whichever service appears first. The
 * contexts' `timeout` / `interval` helpers keep their names in both lines.
 *
 * @module src/timer
 */

/**
 * Run `setup` once the Host provides a Timer service.
 *
 * @param {object} ctx - the plugin context, used for `inject`.
 * @param {string} label - effect label for diagnostics.
 * @param {(scoped:object) => (() => void)|void} setup - installs the timers
 *   and returns their disposer.
 */
export function bindTimer(ctx, label, setup) {
  let started = false
  const bind = scoped => {
    if (started) return
    started = true
    scoped.effect(() => setup(scoped), label)
  }
  // `std:timer` is the 0.4 spelling; `timer` keeps older hosts working.
  ctx.inject(['std:timer'], bind)
  ctx.inject(['timer'], bind)
}
