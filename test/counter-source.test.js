// ── NUT-13 counter source tests ────────────────────────────────────────────
// Run with: npm test
//
// The counter is fund-critical in both directions. Hand the same value to two
// operations and they derive the same blinded messages: the mint refuses the
// second as already issued and that ecash is gone. Skip a value and seed
// recovery walks past the proofs behind it.
//
// cashu-ts calls the counter source re-entrantly from mintProofsBolt11,
// wallet.send and meltProofsBolt11, which run concurrently by design - so
// these are all concurrency tests. Layer 1 (the keyed mutex) is tested over a
// store that is deliberately NOT atomic; layer 2 (the store primitive) is
// tested over the real backends with no mutex in front of them, so neither
// layer can pass by leaning on the other.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Wallet } from '@cashu/cashu-ts';

import { createCounterSource } from '../lib/counter-source.js';
import { FileStore } from '../store/file-store.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

var KEYSET = '00ad268c4d1f5826';
var OTHER_KEYSET = '0099887766554433';

var tick = () => new Promise(r => setImmediate(r));

/**
 * A store whose reserveCounter is a read-modify-write with a real gap in the
 * middle - the shape every async backend has. On its own it races; the point
 * is that the counter source must not let it.
 */
var makeSlowStore = () => {
    var counters = {};
    var inFlight = {};
    var peakPerKey = 0;
    var peakTotal = 0;

    var enter = id => {
        inFlight[id] = (inFlight[id] || 0) + 1;
        peakPerKey = Math.max(peakPerKey, inFlight[id]);
        peakTotal = Math.max(peakTotal, Object.values(inFlight).reduce((a, b) => a + b, 0));
    };
    var leave = id => { inFlight[id]--; };

    return {
        counters,
        peak: () => ({ perKey: peakPerKey, total: peakTotal }),
        reserveCounter: async (id, n) => {
            enter(id);
            var start = counters[id] || 0;
            await tick();
            if (n > 0) counters[id] = start + n;
            leave(id);
            return start;
        },
        advanceCounter: async (id, minNext) => {
            enter(id);
            var current = counters[id] || 0;
            await tick();
            if (minNext > current) counters[id] = minNext;
            leave(id);
            return Math.max(current, minNext);
        },
    };
};

var sourceOver = store => createCounterSource({ getStore: () => store });

// Every counter in a set of reserved ranges, so overlaps are visible.
var expand = ranges => ranges.flatMap(r => {
    var out = [];
    for (var i = 0; i < r.count; i++) out.push(r.start + i);
    return out;
});

var duplicatesIn = counters => {
    var seen = new Set();
    var dupes = new Set();
    for (var c of counters) {
        if (seen.has(c)) dupes.add(c);
        seen.add(c);
    }
    return [...dupes].sort((a, b) => a - b);
};

var tmpFileStore = async () => {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-counter-'));
    var store = new FileStore({ stateFile: path.join(dir, 'state.enc'), passphrase: 'test-passphrase' });
    await store.init();
    return store;
};

// better-sqlite3 is an optional dependency - skip its cases when absent
// rather than failing a suite that is meant to need nothing installed.
var loadSqliteStore = async () => {
    try {
        await import('better-sqlite3');
        return (await import('../store/sqlite-store.js')).SqliteStore;
    } catch (e) {
        return null;
    }
};

// ── The failure being fixed ────────────────────────────────────────────────

describe('the race being closed', () => {
    // Sentinel: this is the counter source as it was, a read-modify-write over
    // getCounter/setCounter with an await in the middle. If this ever stops
    // colliding, the tests below have stopped proving anything and the harness
    // itself is broken.
    test('an unserialized read-modify-write hands the same counters to three callers', async () => {
        var store = makeSlowStore();
        var unsafe = {
            reserve: async (id, n) => {
                var current = store.counters[id] || 0;
                await tick();
                if (n > 0) store.counters[id] = current + n;
                return { start: current, count: n };
            },
        };

        var ranges = await Promise.all([
            unsafe.reserve(KEYSET, 4),   // mintProofsBolt11
            unsafe.reserve(KEYSET, 4),   // meltProofsBolt11 blank outputs
            unsafe.reserve(KEYSET, 4),   // wallet.send
        ]);

        assert.deepEqual(ranges.map(r => r.start), [0, 0, 0], 'all three read the same cursor');
        assert.deepEqual(duplicatesIn(expand(ranges)), [0, 1, 2, 3]);
        assert.equal(store.counters[KEYSET], 4, '12 counters handed out, cursor moved by 4');
    });
});

// ── Layer 1: the keyed mutex in the counter source ─────────────────────────

describe('counter source serialization', () => {
    test('concurrent reservations for one keyset never overlap', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);

        var ranges = await Promise.all([
            source.reserve(KEYSET, 4),
            source.reserve(KEYSET, 4),
            source.reserve(KEYSET, 4),
        ]);

        var counters = expand(ranges);
        assert.deepEqual(duplicatesIn(counters), [], 'no counter was issued twice');
        assert.equal(counters.length, 12);
        assert.deepEqual([...counters].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
            'the issued counters are contiguous - none skipped either');
        assert.equal(store.counters[KEYSET], 12, 'the durable cursor accounts for every counter issued');
    });

    test('the store never sees two in-flight reservations for the same keyset', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);

        await Promise.all([
            source.reserve(KEYSET, 2),
            source.reserve(KEYSET, 2),
            source.advanceToAtLeast(KEYSET, 1),
            source.reserve(KEYSET, 2),
        ]);

        assert.equal(store.peak().perKey, 1, 'the read-modify-write is exclusive');
    });

    test('different keysets do not wait on each other', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);

        await Promise.all([
            source.reserve(KEYSET, 3),
            source.reserve(OTHER_KEYSET, 3),
        ]);

        assert.equal(store.peak().perKey, 1);
        assert.equal(store.peak().total, 2, 'a second mint keeps minting while the first reserves');
        assert.equal(store.counters[KEYSET], 3);
        assert.equal(store.counters[OTHER_KEYSET], 3);
    });

    test('mixed reserves and bumps stay monotonic under concurrency', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);

        var results = await Promise.all([
            source.reserve(KEYSET, 5),
            source.advanceToAtLeast(KEYSET, 100),
            source.reserve(KEYSET, 5),
            source.advanceToAtLeast(KEYSET, 50),
            source.reserve(KEYSET, 5),
        ]);

        var ranges = results.filter(Boolean);
        assert.deepEqual(duplicatesIn(expand(ranges)), [], 'a bump landing mid-flight never re-issues a range');
        var peek = await source.reserve(KEYSET, 0);
        assert.ok(peek.start >= 100, 'the cursor never moved back below the bump');
        assert.equal(peek.start, store.counters[KEYSET]);
    });

    test('a failing store write releases the lock instead of wedging the keyset', async () => {
        var store = makeSlowStore();
        var failing = {
            reserveCounter: async (id, n) => {
                if (n === 99) throw new Error('backend down');
                return store.reserveCounter(id, n);
            },
            advanceCounter: (id, minNext) => store.advanceCounter(id, minNext),
        };
        var source = sourceOver(failing);

        await assert.rejects(() => source.reserve(KEYSET, 99), /backend down/);
        var after = await source.reserve(KEYSET, 4);
        assert.deepEqual(after, { start: 0, count: 4 }, 'the next reservation still runs, and nothing was consumed');
    });
});

// ── The cashu-ts CounterSource contract ────────────────────────────────────
// @cashu/cashu-ts lib/types/index.d.ts:367 - `reserve` resolves to
// { start, count }; n may be 0, which must not mutate and reads the cursor
// back (that is wallet.counters.peekNext()).

describe('cashu-ts CounterSource contract', () => {
    test('reserve returns the range it consumed', async () => {
        var source = sourceOver(makeSlowStore());
        assert.deepEqual(await source.reserve(KEYSET, 3), { start: 0, count: 3 });
        assert.deepEqual(await source.reserve(KEYSET, 2), { start: 3, count: 2 });
    });

    test('reserve(id, 0) peeks without moving the cursor', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);
        await source.reserve(KEYSET, 7);

        assert.deepEqual(await source.reserve(KEYSET, 0), { start: 7, count: 0 });
        assert.deepEqual(await source.reserve(KEYSET, 0), { start: 7, count: 0 });
        assert.equal(store.counters[KEYSET], 7);
        assert.deepEqual(await source.reserve('never-seen-keyset', 0), { start: 0, count: 0 });
        assert.equal(store.counters['never-seen-keyset'], undefined, 'peeking does not create the row');
    });

    test('advanceToAtLeast bumps forward and never back', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);

        await source.advanceToAtLeast(KEYSET, 128);
        assert.equal(store.counters[KEYSET], 128);
        await source.advanceToAtLeast(KEYSET, 64);
        assert.equal(store.counters[KEYSET], 128, 'a lower bound is a no-op');
        assert.deepEqual(await source.reserve(KEYSET, 1), { start: 128, count: 1 });
    });

    test('a count that would rewind the cursor is refused, not clamped', async () => {
        var store = makeSlowStore();
        var source = sourceOver(store);
        await source.reserve(KEYSET, 10);

        await assert.rejects(() => source.reserve(KEYSET, -1), /non-negative/);
        await assert.rejects(() => source.reserve(KEYSET, 1.5), /safe integer/);
        await assert.rejects(() => source.advanceToAtLeast(KEYSET, -5), /non-negative/);
        assert.equal(store.counters[KEYSET], 10, 'the cursor is untouched');
    });

    test('a real cashu-ts Wallet drives it', async () => {
        // The counters facade is the one part of cashu-ts that reaches a
        // CounterSource without touching the network, so it can be driven for
        // real here. peekNext() is `reserve(id, 0)` - if that ever mutated,
        // merely looking at the cursor would burn a counter.
        var store = makeSlowStore();
        var wallet = new Wallet('https://mint.example', {
            bip39seed: new Uint8Array(64).fill(7),
            secretsPolicy: 'deterministic',
            counterSource: sourceOver(store),
        });

        assert.equal(await wallet.counters.peekNext(KEYSET), 0);
        assert.equal(store.counters[KEYSET], undefined, 'peeking did not consume a counter');

        await wallet.counters.advanceToAtLeast(KEYSET, 128);
        assert.equal(await wallet.counters.peekNext(KEYSET), 128);
        assert.equal(store.counters[KEYSET], 128);
    });

    test('a store without the atomic primitives is refused outright', async () => {
        // The getCounter/setCounter pair is exactly the race being fixed, so
        // there is no fallback to it.
        var legacy = { getCounter: async () => 0, setCounter: async () => {} };
        await assert.rejects(() => sourceOver(legacy).reserve(KEYSET, 1), /atomic reserveCounter/);
        await assert.rejects(() => sourceOver(null).reserve(KEYSET, 1), /not initialized/);
    });
});

// ── Layer 2: the store primitives, with no mutex in front ──────────────────
// The keyed mutex covers one process. The single-instance guard is a same-host
// PID file (lib/instance-lock.js), so it cannot cover two hosts on one MySQL
// database - the reservation has to be atomic in the backend too. These call
// the backends directly, concurrently, with nothing serializing them.

describe('store backends reserve atomically', () => {
    var concurrentReserves = async (store, n) => {
        var starts = await Promise.all([
            store.reserveCounter(KEYSET, n),
            store.reserveCounter(KEYSET, n),
            store.reserveCounter(KEYSET, n),
        ]);
        return starts.map(start => ({ start, count: n }));
    };

    test('FileStore.reserveCounter', async () => {
        var store = await tmpFileStore();
        var ranges = await concurrentReserves(store, 4);

        assert.deepEqual(duplicatesIn(expand(ranges)), []);
        assert.deepEqual(ranges.map(r => r.start).sort((a, b) => a - b), [0, 4, 8]);
        assert.equal(await store.getCounter(KEYSET), 12);
    });

    test('FileStore.reserveCounter(0) peeks, advanceCounter is monotonic', async () => {
        var store = await tmpFileStore();
        assert.equal(await store.reserveCounter(KEYSET, 0), 0);
        assert.equal(await store.getCounter(KEYSET), null, 'peeking did not create the counter');

        assert.equal(await store.reserveCounter(KEYSET, 5), 0);
        assert.equal(await store.reserveCounter(KEYSET, 0), 5);
        assert.equal(await store.advanceCounter(KEYSET, 3), 5, 'a lower bound is a no-op');
        assert.equal(await store.advanceCounter(KEYSET, 9), 9);
        assert.equal(await store.reserveCounter(KEYSET, 1), 9);
    });

    test('FileStore keeps the reserved cursor across a reopen', async () => {
        var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-counter-'));
        var file = path.join(dir, 'state.enc');
        var first = new FileStore({ stateFile: file, passphrase: 'test-passphrase' });
        await first.init();
        await first.reserveCounter(KEYSET, 6);

        var second = new FileStore({ stateFile: file, passphrase: 'test-passphrase' });
        await second.init();
        assert.equal(await second.getCounter(KEYSET), 6, 'a restart must not re-issue counter 0');
    });

    test('SqliteStore.reserveCounter', async () => {
        var SqliteStore = await loadSqliteStore();
        if (!SqliteStore) return; // optional dependency not installed

        var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-counter-'));
        var store = new SqliteStore({
            sqlitePath: path.join(dir, 'state.db'),
            passphrase: 'test-passphrase',
            stateFile: path.join(dir, 'state.enc'),
        });
        await store.init();

        var ranges = await concurrentReserves(store, 4);
        assert.deepEqual(duplicatesIn(expand(ranges)), []);
        assert.deepEqual(ranges.map(r => r.start).sort((a, b) => a - b), [0, 4, 8]);
        assert.equal(await store.getCounter(KEYSET), 12);

        assert.equal(await store.reserveCounter(OTHER_KEYSET, 0), 0);
        assert.equal(await store.getCounter(OTHER_KEYSET), null, 'peeking did not create the row');
        assert.equal(await store.advanceCounter(KEYSET, 5), 12, 'a lower bound is a no-op');
        assert.equal(await store.advanceCounter(KEYSET, 20), 20);
        assert.equal(await store.reserveCounter(KEYSET, 1), 20);
        await store.close();
    });
});
