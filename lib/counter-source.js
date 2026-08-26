// ── NUT-13 Counter Source ──────────────────────────────────────────────────
//
// Deterministic secrets (NUT-13) derive every blinded message from the seed
// plus a per-keyset counter. The counter is therefore fund-critical in both
// directions:
//
//   REUSE  - two operations deriving from the same counter produce IDENTICAL
//            blinded messages. The mint refuses the second as already issued,
//            and the ecash behind it is gone.
//   SKIP   - a counter that is handed out but never lands in the store leaves
//            a hole the cursor has already moved past, so `nutbits restore`
//            (NUT-09 batchRestore) can walk right over those proofs.
//
// So a reservation must be all-or-nothing: read the cursor, move it, and hand
// back the range that no one else can be handed.
//
// WHO CALLS THIS. Not NUTbits directly - cashu-ts does, from inside
// mintProofsBolt11, wallet.send and meltProofsBolt11 (see addCountersToOutputTypes
// / reserveFor in @cashu/cashu-ts). Those three run concurrently by design: an
// incoming payment mints while an outgoing one melts. Nothing above this module
// serializes them against each other, because withPaymentLock is keyed per mint
// and withQuoteLock per quote - neither is keyed on the keyset the counter
// belongs to.
//
// TWO LAYERS OF ATOMICITY, deliberately:
//
//   1. this module - a keyed mutex, one key per keyset id, so the store round
//      trip cannot interleave with another reservation for the same keyset.
//   2. the store    - `reserveCounter` / `advanceCounter` are atomic in the
//      backend itself (one statement on SQLite, one transaction on MySQL, the
//      write lock on FileStore). The in-process mutex cannot cover a second
//      writer, and the single-instance guard is a same-host PID file that does
//      NOT cover two machines sharing one MySQL database - see
//      lib/instance-lock.js and docs/DATABASE.md.
//
// LOCK ORDER.  withPaymentLock / withQuoteLock  ->  counter lock  ->  store lock
//
// The counter lock is a LEAF: while it is held this module only calls the two
// store methods above, and neither calls back out. It is never held across a
// mint call, so a hung mint cannot wedge a keyset's counter. Nothing else in
// the process takes a counter lock, and no single operation holds two of them,
// so there is no cycle and no hold-and-wait between keysets.
//
// SHARE ONE SOURCE per store. Every wallet must be constructed with the SAME
// counter source object, or two sources would hold two independent mutexes and
// layer 1 would serialize nothing. cashu-ts says the same thing in
// docs-src/deterministic_counters.md ("Do NOT pass a fresh CounterSource for
// the same seed unless you know exactly why").

import { createKeyedMutex } from './mutex.js';

// Counts and cursors are indexes into a derivation path: whole, non-negative,
// and small. A negative count would rewind the cursor and re-issue secrets
// that are already spent, so it is refused rather than clamped.
var assertIndex = (value, what) => {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`NUT-13 counter: ${what} must be a non-negative safe integer, got ${value}`);
    }
};

/**
 * A cashu-ts CounterSource backed by the NUTbits store.
 *
 * Matches the interface in @cashu/cashu-ts (lib/types/index.d.ts, `CounterSource`):
 * `reserve(keysetId, n)` resolves to `{ start, count }` and n may be 0, which
 * MUST NOT mutate anything and reads back the current cursor (that is how
 * `wallet.counters.peekNext()` is implemented).
 *
 * @param {object}   opts
 * @param {() => object} opts.getStore  resolves the live store - read late, so
 *                                      the source can be built before boot
 *                                      finishes wiring the backend up
 * @param {object}   [opts.log]         optional logger, debug lines only
 * @param {Function} [opts.lock]        injectable keyed mutex, for tests
 */
export function createCounterSource({ getStore, log, lock } = {}) {
    var withCounterLock = lock || createKeyedMutex();

    var store = () => {
        var s = getStore();
        if (!s) throw new Error('NUT-13 counter: store is not initialized yet');
        if (typeof s.reserveCounter !== 'function' || typeof s.advanceCounter !== 'function') {
            // Never fall back to getCounter + setCounter: that read-modify-write
            // is exactly the race this module exists to close.
            throw new Error('NUT-13 counter: store backend does not implement atomic reserveCounter/advanceCounter');
        }
        return s;
    };

    return {
        // Reserve n counters for a keyset. Returns the half-open range
        // [start, start + count) that is now ours alone.
        reserve: async (keysetId, n) => {
            assertIndex(n, 'count');
            return withCounterLock(keysetId, async () => {
                var start = await store().reserveCounter(keysetId, n);
                if (n > 0) log?.debug?.('NUT-13: counters reserved', { keyset: keysetId, start, count: n });
                return { start, count: n };
            });
        },

        // Monotonic bump - used after a seed restore, and by cashu-ts when a
        // caller pins output counters by hand. Never moves the cursor back.
        advanceToAtLeast: async (keysetId, minNext) => {
            assertIndex(minNext, 'minNext');
            await withCounterLock(keysetId, async () => {
                var next = await store().advanceCounter(keysetId, minNext);
                log?.debug?.('NUT-13: counter advanced', { keyset: keysetId, minNext, next });
            });
        },

        // Optional in the cashu-ts interface, and a stub here as it always has
        // been: NUTbits never calls wallet.counters.snapshot(). The durable
        // cursor is the store's `counters` table - read that, not this.
        snapshot: async () => ({}),
    };
}
