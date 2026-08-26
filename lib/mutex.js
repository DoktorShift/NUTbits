// ── Mutex ──────────────────────────────────────────────────────────────────
// Promise-chain mutexes, in two flavours:
//
//   createMutex()       one lock
//   createKeyedMutex()  one lock per key, entries dropped when a key drains
//
// Semantics: fn() runs only after every previously queued fn() for the same
// lock has settled. fn() is always deferred to a microtask, so timing does not
// change with contention. A rejecting fn() releases the lock and propagates to
// its own caller - it never poisons the chain for later waiters.
//
// SCOPE: these serialize one event loop. They are not cluster locks. NUTbits
// runs as a single process (the management API is hosted in-process by the
// bridge); running two instances against one state backend is unsupported and
// is refused at boot. See docs/DATABASE.md.
//
// NO TIMEOUTS, deliberately. Releasing a lock while its holder is still
// running would defeat the point - two concurrent melts selecting the same
// proofs corrupt state far worse than a stall. Where a stall is possible the
// timeout belongs on the operation, so that the holder finishes and the lock
// is handed on normally: see withMintTimeout in nutbits.js, which bounds the
// mint calls the payment lock is held across (NUTBITS_MINT_TIMEOUT_MS).

/**
 * A single mutex.
 * @returns {<T>(fn: () => Promise<T> | T) => Promise<T>} runs fn exclusively
 */
export function createMutex() {
    var tail = Promise.resolve();

    return function runExclusive(fn) {
        var release;
        var next = new Promise(resolve => { release = resolve; });
        var result = tail.then(fn);
        tail = next;
        // Hand the lock on once fn settles, success or failure alike. This also
        // marks `result` as handled, so a rejecting fn cannot surface as an
        // unhandled rejection before the caller attaches its own handler.
        //
        // release() is called with NO argument on purpose. Passing the settled
        // value through would make `next` adopt it, and a thenable rejection
        // reason would then either wedge the lock forever (pending) or poison
        // every later waiter (rejected).
        result.then(() => release(), () => release());
        return result;
    };
}

/**
 * One mutex per key. Keys are independent: work on key A never waits on key B.
 * @returns {<T>(key: unknown, fn: () => Promise<T> | T) => Promise<T>}
 */
export function createKeyedMutex() {
    var chains = new Map();

    function runExclusive(key, fn) {
        var prev = chains.get(key) || Promise.resolve();
        var release;
        var next = new Promise(resolve => { release = resolve; });
        var result = prev.then(fn);
        chains.set(key, next);
        result.then(() => release(), () => release());   // no argument - see createMutex
        // Drop the entry once this key drains, so a long-lived process cannot
        // accumulate one Map entry per key it has ever seen. Only the current
        // tail may delete - a later waiter has already replaced it.
        next.then(() => { if (chains.get(key) === next) chains.delete(key); });
        return result;
    }

    // Number of keys with work queued or in flight. Diagnostics and tests only.
    runExclusive.activeKeys = () => chains.size;

    return runExclusive;
}
