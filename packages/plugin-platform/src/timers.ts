// Type-only source for the timer globals installed by the host bootstrap on the logic entry.
// The generator verifies these declared names against the host bootstrap's actual global
// definitions; standard pages and custom WebView pages do not include them.
// These timers use the host's bounded scheduler (single delay at most 15 seconds and a
// per-instance pending operation limit), not browser or Node timers, and add no permissions.

/**
 * Schedules a timer callback through the host bootstrap on the logic entry only.
 * `millis` is clamped to 0..15000; reaching the per-instance operation limit throws an error with `code: 'busy'`.
 */
declare function setTimeout<TArgs extends unknown[]>(callback: (...args: TArgs) => void, millis?: number, ...args: TArgs): number

/** Cancels a timer started by the logic entry's `setTimeout`. */
declare function clearTimeout(id: number): void
