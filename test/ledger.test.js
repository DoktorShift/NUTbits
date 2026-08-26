// ── Ledger tests ───────────────────────────────────────────────────────────
// Run with: npm test
//
// These pin the allocation invariant:
//
//     Σ dedicated_balance_msat (live)  +  Σ open reservations  ≤  pool
//
// Everything here is pure logic against fakes - no mint, no relay, no store
// backend. The concurrency cases matter most: they are the ones that regressed
// into a fund-safety bug, and they are the ones a reviewer cannot check by eye.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createLedger, LedgerError } from '../ledger.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

var MINT = 'https://mint.example';

// A store double that records writes so tests can assert the durable copy is
// kept in step with the working copy. `reservations` is a real durable copy:
// the ledger writes through to it on every transition, so every test in this
// file exercises the persistence path as well as the in-memory one.
var makeStore = proofsByMint => {
    var writes = [];
    var reservations = new Map();
    return {
        writes,
        reservations,
        getProofs: async url => proofsByMint[url] || [],
        updateConnection: async (pubkey, fields) => { writes.push({ pubkey, fields }); },
        setProofs: (url, proofs) => { proofsByMint[url] = proofs; },
        listReservations: async () => [...reservations.values()].map(r => ({ ...r })),
        setReservation: async (id, record) => { reservations.set(Number(id), { ...record }); },
        deleteReservation: async id => { reservations.delete(Number(id)); },
    };
};

var makeLog = () => {
    var entries = { info: [], warn: [], error: [], debug: [] };
    var record = level => (msg, data) => entries[level].push({ msg, data });
    return { entries, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
};

// sats -> a proof set the store can hand back
var proofs = sats => (sats > 0 ? [{ amount: sats }] : []);

/**
 * Build a ledger over a fake world.
 * @param {object} opts
 * @param {number} opts.poolSats        total ecash held
 * @param {object} opts.connections     pubkey -> connection record
 * @param {number} opts.feeReservePct   defaults to 0 so arithmetic stays exact
 */
var setup = ({ poolSats = 0, connections = {}, feeReservePct = 0, mints } = {}) => {
    var proofsByMint = mints || { [MINT]: proofs(poolSats) };
    var store = makeStore(proofsByMint);
    var config = { feeReservePct };
    var log = makeLog();
    var ledger = createLedger({
        store,
        config,
        log,
        getConnections: () => connections,
        listMints: () => Object.keys(proofsByMint),
    });
    return { ledger, store, config, log, connections, proofsByMint };
};

var dedicatedConn = (sats, extra) => ({ dedicated: true, dedicated_balance_msat: sats * 1000, ...extra });
var sharedConn = extra => ({ dedicated: false, ...extra });

var sats = msat => Math.floor(msat / 1000);

// Assert a promise rejects with a LedgerError of the given code (and scope).
var rejects = async (promise, code, scope) => {
    var caught = null;
    try { await promise; } catch (e) { caught = e; }
    assert.ok(caught instanceof LedgerError, `expected LedgerError, got ${caught}`);
    assert.equal(caught.code, code);
    if (scope) assert.equal(caught.scope, scope);
    return caught;
};

// ── The reported vulnerability ─────────────────────────────────────────────

describe('overspend race (the reported vulnerability)', () => {
    test('two concurrent payments on one allocation: the second is refused', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,                          // pool is not the constraint
            connections: { alice: dedicatedConn(1000) },
        });

        // Both requests arrive before either has paid - the exact interleaving
        // that let 1800 sats leave a 1000 sat allocation.
        var results = await Promise.allSettled([
            ledger.reserve('alice', 900 * 1000),
            ledger.reserve('alice', 900 * 1000),
        ]);

        var accepted = results.filter(r => r.status === 'fulfilled');
        var refused = results.filter(r => r.status === 'rejected');
        assert.equal(accepted.length, 1, 'exactly one payment may proceed');
        assert.equal(refused.length, 1);
        assert.equal(refused[0].reason.code, 'INSUFFICIENT_BALANCE');
        assert.equal(refused[0].reason.scope, 'allocation');

        // And the allocation is untouched until the winner settles.
        assert.equal(connections.alice.dedicated_balance_msat, 1000 * 1000);
    });

    test('ten concurrent payments never oversubscribe the allocation', async () => {
        var { ledger } = setup({
            poolSats: 100_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var attempts = [];
        for (var i = 0; i < 10; i++) attempts.push(ledger.reserve('alice', 300 * 1000));
        var results = await Promise.allSettled(attempts);

        var accepted = results.filter(r => r.status === 'fulfilled');
        assert.equal(accepted.length, 3, '1000 sats admits exactly three 300 sat payments');
    });

    test('sequential control: settle then retry behaves as before', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var first = await ledger.reserve('alice', 900 * 1000);
        await ledger.settle(first, 900 * 1000);
        assert.equal(sats(connections.alice.dedicated_balance_msat), 100);

        await rejects(ledger.reserve('alice', 900 * 1000), 'INSUFFICIENT_BALANCE', 'allocation');
    });
});

// ── Reservation lifecycle ──────────────────────────────────────────────────

describe('reservation lifecycle', () => {
    test('settle debits what was actually spent, not what was reserved', async () => {
        var { ledger, connections, store } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
            feeReservePct: 0.01,
        });

        var id = await ledger.reserve('alice', 500 * 1000);
        // 500 sats + 2 sats routing fee + 0 service fee
        await ledger.settle(id, 502 * 1000);

        assert.equal(sats(connections.alice.dedicated_balance_msat), 498);
        // The durable copy is written in step with the working copy.
        var last = store.writes[store.writes.length - 1];
        assert.equal(last.pubkey, 'alice');
        assert.equal(last.fields.dedicated_balance_msat, 498 * 1000);
        assert.equal(last.fields.balance, 498 * 1000);
    });

    test('release hands the funds straight back', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var id = await ledger.reserve('alice', 900 * 1000);
        await rejects(ledger.reserve('alice', 900 * 1000), 'INSUFFICIENT_BALANCE');

        await ledger.release(id);
        var second = await ledger.reserve('alice', 900 * 1000);
        assert.ok(second, 'funds are available again once the first payment is known to have failed');
        assert.equal(connections.alice.dedicated_balance_msat, 1000 * 1000, 'a released payment debits nothing');
    });

    test('hold keeps the funds committed - an unknown outcome is never handed back', async () => {
        var { ledger, connections, log } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var id = await ledger.reserve('alice', 900 * 1000);
        await ledger.hold(id, 'mint timed out');

        // The funds stay unavailable: the payment may well have settled.
        await rejects(ledger.reserve('alice', 900 * 1000), 'INSUFFICIENT_BALANCE', 'allocation');
        assert.equal(connections.alice.dedicated_balance_msat, 1000 * 1000);
        assert.equal(log.entries.error.length, 1, 'a held payment is logged at error level');

        var snap = await ledger.snapshot();
        assert.equal(snap.held_count, 1);
        assert.equal(snap.in_flight[0].reason, 'mint timed out');
    });

    test('resolveHold settles or returns, and only applies to held reservations', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000), bob: dedicatedConn(1000) },
        });

        var live = await ledger.reserve('alice', 100 * 1000);
        await rejects(ledger.resolveHold(live, true), 'NOT_HELD');

        var a = await ledger.reserve('alice', 200 * 1000);
        await ledger.hold(a, 'timeout');
        await ledger.resolveHold(a, true, 200 * 1000);
        assert.equal(sats(connections.alice.dedicated_balance_msat), 800, 'resolved as settled: debited');

        var b = await ledger.reserve('bob', 200 * 1000);
        await ledger.hold(b, 'timeout');
        await ledger.resolveHold(b, false);
        assert.equal(sats(connections.bob.dedicated_balance_msat), 1000, 'resolved as not settled: untouched');

        await rejects(ledger.resolveHold(9999, true), 'NOT_FOUND');
    });

    test('resolveHold validates before releasing, so a bad amount cannot free the funds', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var id = await ledger.reserve('alice', 300 * 1000);
        await ledger.hold(id, 'timeout');

        // An absurd amount reaches here from the API. Refusing it must leave the
        // reservation intact - releasing it without a debit would hand alice
        // back money a settled payment had already spent.
        await rejects(ledger.resolveHold(id, true, Number.MAX_SAFE_INTEGER + 10), 'INVALID_AMOUNT');

        var snap = await ledger.snapshot();
        assert.equal(snap.held_count, 1, 'still held, still resolvable');
        assert.equal(connections.alice.dedicated_balance_msat, 1000 * 1000);

        await ledger.resolveHold(id, true, 300 * 1000);
        assert.equal(sats(connections.alice.dedicated_balance_msat), 700);
    });

    test('settling an unknown reservation is a no-op, not a crash', async () => {
        var { ledger, log } = setup({ poolSats: 1000, connections: { alice: dedicatedConn(100) } });
        await ledger.settle(4242, 1000);
        await ledger.release(4242);
        await ledger.hold(4242, 'gone');
        assert.equal(log.entries.warn.length, 1);
    });
});

// ── withReservation ────────────────────────────────────────────────────────

describe('withReservation', () => {
    test('settles on success and returns the payment value', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var value = await ledger.withReservation('alice', 500 * 1000, async () => ({
            settled: true,
            spentMsat: 505 * 1000,
            value: { preimage: 'abc' },
        }));

        assert.deepEqual(value, { preimage: 'abc' });
        assert.equal(sats(connections.alice.dedicated_balance_msat), 495);
    });

    test('releases when the mint confirms nothing moved', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        await ledger.withReservation('alice', 500 * 1000, async () => ({ settled: false, value: null }));

        assert.equal(sats(connections.alice.dedicated_balance_msat), 1000);
        var snap = await ledger.snapshot();
        assert.equal(snap.reserved_msat, 0, 'no reservation is left behind');
    });

    test('holds and rethrows when the payment call throws', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        await assert.rejects(
            ledger.withReservation('alice', 500 * 1000, async () => { throw new Error('socket hang up'); }),
            /socket hang up/
        );

        // Funds stay committed - the melt may have reached the mint.
        var snap = await ledger.snapshot();
        assert.equal(snap.held_count, 1);
        assert.equal(sats(snap.all_reserved_msat), 500);
        // Committed out of alice's OWN allocation, so it is not also withheld
        // from the shared pot - that would charge the operator for it too.
        assert.equal(snap.reserved_msat, 0);
        assert.equal(sats(await ledger.balanceFor('alice')), 500);
        assert.equal(connections.alice.dedicated_balance_msat, 1000 * 1000);
    });

    test('holds when the payment result does not report an outcome', async () => {
        var { ledger } = setup({ poolSats: 10_000, connections: { alice: dedicatedConn(1000) } });
        await ledger.withReservation('alice', 100 * 1000, async () => ({ value: 'no settled field' }));
        var snap = await ledger.snapshot();
        assert.equal(snap.held_count, 1, 'an unreported outcome is treated as unknown, never as failure');
    });

    test('a reservation cannot leak, whatever the payment does', async () => {
        var { ledger } = setup({ poolSats: 10_000, connections: { alice: dedicatedConn(1000) } });

        await ledger.withReservation('alice', 100 * 1000, async () => ({ settled: true, spentMsat: 100 * 1000 }));
        await ledger.withReservation('alice', 100 * 1000, async () => ({ settled: false }));
        await ledger.withReservation('alice', 100 * 1000, async () => ({ settled: null })).catch(() => {});

        var snap = await ledger.snapshot();
        assert.equal(snap.in_flight.length, 1, 'only the unknown-outcome payment is still committed');
        assert.equal(snap.in_flight[0].held, true);
    });
});

// ── Overspend protection ───────────────────────────────────────────────────
// The reservation is sized from a percentage estimate; the mint quotes its own
// fee reserve. If the actual spend exceeds the commitment, the pool shrinks by
// more than the allocation does - and the difference comes out of somebody
// else's backing.

describe('overspend protection', () => {
    test('the payment is told what was committed, so it can refuse to exceed it', async () => {
        var { ledger } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
            feeReservePct: 0.01,
        });

        var seen = null;
        await ledger.withReservation('alice', 500 * 1000, async committedMsat => {
            seen = committedMsat;
            return { settled: false };
        });

        // ceil(500000 / 0.99) - the gross, not the net.
        assert.equal(seen, Math.ceil(500 * 1000 / 0.99));
        assert.ok(seen > 500 * 1000, 'the ceiling includes the fee reserve');
    });

    test('settle never refuses, whatever amount it is handed', async () => {
        var { ledger, connections, log } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        // A negative or fractional amount used to throw BEFORE the reservation
        // was deleted, stranding it with no way to clear it - strictly worse
        // than recording an estimate, because the money has already moved.
        for (var bad of [-1000, 1.5, NaN, undefined]) {
            var id = await ledger.reserve('alice', 100 * 1000);
            await ledger.settle(id, bad);
            var snap = await ledger.snapshot();
            assert.equal(snap.all_reserved_msat, 0, `settle(${bad}) must still clear the reservation`);
        }
        assert.equal(log.entries.error.length, 4, 'and each fallback is logged');
        assert.equal(sats(connections.alice.dedicated_balance_msat), 600, 'falls back to the reserved amount');
    });
});

// ── Pool accounting: dedicated vs shared ───────────────────────────────────

describe('pool accounting', () => {
    test('a shared spender cannot reach into dedicated allocations', async () => {
        var { ledger } = setup({
            poolSats: 1000,
            connections: {
                alice: dedicatedConn(900),
                ops: sharedConn(),
            },
        });

        // Only 100 sats are unallocated.
        await ledger.reserve('ops', 100 * 1000);
        await rejects(ledger.reserve('ops', 1 * 1000), 'INSUFFICIENT_BALANCE', 'pool');
    });

    test('the operator pot excludes allocations (the deterministic bug)', async () => {
        var { ledger } = setup({
            poolSats: 1000,
            connections: { alice: dedicatedConn(1000) },
        });

        // Every sat is spoken for. The operator - pubkey null - gets nothing,
        // where previously they could spend the whole pool.
        await rejects(ledger.reserve(null, 1 * 1000), 'INSUFFICIENT_BALANCE', 'pool');
    });

    test('a dedicated payment still requires real proofs behind it', async () => {
        var { ledger } = setup({
            poolSats: 100,                              // pool has drained below the allocation
            connections: { alice: dedicatedConn(1000) },
        });

        await rejects(ledger.reserve('alice', 500 * 1000), 'INSUFFICIENT_BALANCE', 'pool');
    });

    test('a dedicated payment in flight does not shrink the shared pot', async () => {
        var { ledger, connections } = setup({
            poolSats: 1000,
            connections: { alice: dedicatedConn(500), ops: sharedConn() },
        });

        var id = await ledger.reserve('alice', 500 * 1000);

        // Alice is spending her OWN 500. The operator's 500 is untouched, and
        // must stay spendable - charging the shared pot as well would subtract
        // the same payment twice.
        assert.equal(sats(await ledger.balanceFor('ops')), 500);
        await ledger.reserve('ops', 500 * 1000);

        // And the pool is now genuinely exhausted.
        await rejects(ledger.fund('alice', 1 * 1000), 'INSUFFICIENT_BALANCE', 'pool');

        // Settling alice drops the pool and her allocation together, so the
        // operator's figure is unchanged throughout.
        await ledger.settle(id, 500 * 1000);
        assert.equal(connections.alice.dedicated_balance_msat, 0);
    });

    test('the pool spans every configured mint, not just the active one', async () => {
        var { ledger } = setup({
            connections: { ops: sharedConn() },
            mints: { 'https://a.example': proofs(600), 'https://b.example': proofs(400) },
        });

        var snap = await ledger.snapshot();
        assert.equal(sats(snap.pool_msat), 1000);
        await ledger.reserve('ops', 1000 * 1000);       // succeeds only if both mints count
    });

    test('a revoked connection holds no claim on the pool', async () => {
        var { ledger } = setup({
            poolSats: 1000,
            connections: {
                gone: dedicatedConn(900, { revoked: true }),
                ops: sharedConn(),
            },
        });

        var snap = await ledger.snapshot();
        assert.equal(snap.allocated_msat, 0);
        await ledger.reserve('ops', 1000 * 1000);       // the whole pool is free again
    });
});

// ── fund / withdraw / revoke ───────────────────────────────────────────────

describe('allocation management', () => {
    test('fund is bounded by the unallocated pool', async () => {
        var { ledger, connections } = setup({
            poolSats: 1000,
            connections: { alice: dedicatedConn(0), bob: dedicatedConn(600) },
        });

        await ledger.fund('alice', 400 * 1000);
        assert.equal(sats(connections.alice.dedicated_balance_msat), 400);
        await rejects(ledger.fund('alice', 1 * 1000), 'INSUFFICIENT_BALANCE', 'pool');
    });

    test('two concurrent funds cannot oversubscribe the pool', async () => {
        var { ledger } = setup({
            poolSats: 1000,
            connections: { alice: dedicatedConn(0), bob: dedicatedConn(0) },
        });

        var results = await Promise.allSettled([
            ledger.fund('alice', 800 * 1000),
            ledger.fund('bob', 800 * 1000),
        ]);

        assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
        assert.equal(results.filter(r => r.status === 'rejected').length, 1);
    });

    test('fund accounts for in-flight payments', async () => {
        var { ledger } = setup({
            poolSats: 1000,
            connections: { alice: dedicatedConn(0), ops: sharedConn() },
        });

        await ledger.reserve('ops', 700 * 1000);
        await rejects(ledger.fund('alice', 400 * 1000), 'INSUFFICIENT_BALANCE', 'pool');
        await ledger.fund('alice', 300 * 1000);         // exactly what is left
    });

    test('withdraw cannot take funds committed to an in-flight payment', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        await ledger.reserve('alice', 900 * 1000);

        // This is the withdraw-while-paying double spend: previously the
        // operator took 1000 back and the payment still went out.
        await rejects(ledger.withdraw('alice', 1000 * 1000), 'INSUFFICIENT_BALANCE', 'allocation');

        await ledger.withdraw('alice', 100 * 1000);     // the uncommitted remainder is fine
        assert.equal(sats(connections.alice.dedicated_balance_msat), 900);
    });

    test('revoke returns the uncommitted balance and re-points in-flight payments', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        var id = await ledger.reserve('alice', 900 * 1000);
        var released = await ledger.releaseAll('alice');

        assert.equal(sats(released), 100, 'only the uncommitted part comes back now');
        assert.equal(connections.alice.dedicated_balance_msat, 0, 'the connection drops to zero immediately');

        // Settling afterwards must not debit a connection that no longer holds
        // an allocation - the proofs simply leave the pool.
        await ledger.settle(id, 900 * 1000);
        assert.equal(connections.alice.dedicated_balance_msat, 0);

        var snap = await ledger.snapshot();
        assert.equal(snap.reserved_msat, 0);
    });

    test('revoke then payment failure leaves the funds unallocated, not lost', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000), ops: sharedConn() },
        });

        var id = await ledger.reserve('alice', 900 * 1000);
        await ledger.releaseAll('alice');
        await ledger.release(id);

        assert.equal(connections.alice.dedicated_balance_msat, 0);
        var snap = await ledger.snapshot();
        assert.equal(snap.allocated_msat, 0);
        assert.equal(snap.reserved_msat, 0);
        assert.equal(sats(snap.spendable_msat), 10_000, 'everything is back in the shared pot');
    });

    test('credit adds an incoming payment to a live connection only', async () => {
        var { ledger, connections, log } = setup({
            poolSats: 10_000,
            connections: {
                alice: dedicatedConn(100),
                gone: dedicatedConn(100, { revoked: true }),
                ops: sharedConn(),
            },
        });

        await ledger.credit('alice', 500 * 1000);
        assert.equal(sats(connections.alice.dedicated_balance_msat), 600);

        await ledger.credit('gone', 500 * 1000);
        assert.equal(sats(connections.gone.dedicated_balance_msat), 100, 'a revoked connection is not credited');
        assert.equal(log.entries.warn.length, 1, 'and the operator is told');

        await ledger.credit('ops', 500 * 1000);
        assert.equal(connections.ops.dedicated_balance_msat, undefined, 'shared connections hold no allocation');
    });

    test('concurrent credits do not lose an update', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(0) },
        });

        await Promise.all([
            ledger.credit('alice', 100 * 1000),
            ledger.credit('alice', 200 * 1000),
            ledger.credit('alice', 300 * 1000),
        ]);

        assert.equal(sats(connections.alice.dedicated_balance_msat), 600);
    });
});

// ── Revoked connections ────────────────────────────────────────────────────
// A revoked connection is neither dedicated nor a shared spender. Every path
// has to say so explicitly, or it falls through to the shared branch and is
// handed the whole unallocated pool.

describe('revoked connections', () => {
    var revokedWorld = () => setup({
        poolSats: 10_000,
        connections: { gone: dedicatedConn(500, { revoked: true }), ops: sharedConn() },
    });

    test('cannot reserve - it is not silently treated as a shared spender', async () => {
        var { ledger } = revokedWorld();
        await rejects(ledger.reserve('gone', 100 * 1000), 'REVOKED');
    });

    test('reports a zero balance, not the shared pool', async () => {
        var { ledger } = revokedWorld();
        assert.equal(await ledger.balanceFor('gone'), 0);
        // The shared pot is what it would wrongly have been shown.
        assert.ok(await ledger.balanceFor('ops') > 0);
    });

    test('cannot be funded', async () => {
        var { ledger } = revokedWorld();
        await rejects(ledger.fund('gone', 100 * 1000), 'REVOKED');
    });

    test('can still be withdrawn from - that is the recovery path', async () => {
        var { ledger, connections } = revokedWorld();
        // withdrawableFor still sees the stranded funds even though balanceFor
        // reports zero - otherwise "withdraw all" would answer "nothing to
        // withdraw" on exactly the records that need recovering.
        assert.equal(sats(await ledger.withdrawableFor('gone')), 500);
        assert.equal(await ledger.balanceFor('gone'), 0);
        await ledger.withdraw('gone', 500 * 1000);
        assert.equal(connections.gone.dedicated_balance_msat, 0, 'stranded funds stay recoverable');
    });

    test('withdrawableFor excludes funds committed to a payment in flight', async () => {
        var { ledger } = setup({ poolSats: 10_000, connections: { alice: dedicatedConn(1000) } });
        await ledger.reserve('alice', 400 * 1000);
        assert.equal(sats(await ledger.withdrawableFor('alice')), 600);
    });

    test('revoking twice is a no-op, not a double release', async () => {
        var { ledger } = setup({ poolSats: 10_000, connections: { alice: dedicatedConn(1000) } });
        assert.equal(sats(await ledger.releaseAll('alice')), 1000);
        assert.equal(await ledger.releaseAll('alice'), 0);
    });
});

// ── Fee reserve ────────────────────────────────────────────────────────────

describe('fee reserve', () => {
    test('a payment for the full balance is refused, leaving room for routing fees', async () => {
        var { ledger } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
            feeReservePct: 0.01,
        });

        await rejects(ledger.reserve('alice', 1000 * 1000), 'INSUFFICIENT_BALANCE', 'allocation');
        await ledger.reserve('alice', 990 * 1000);
    });

    test('a fee reserve of zero admits the full balance', async () => {
        var { ledger } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
            feeReservePct: 0,
        });
        await ledger.reserve('alice', 1000 * 1000);
    });

    test('a nonsensical fee reserve cannot divide by zero', async () => {
        var { ledger, config } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });
        config.feeReservePct = 1;                        // 100% - would be a division by zero
        await rejects(ledger.reserve('alice', 900 * 1000), 'INSUFFICIENT_BALANCE');
        config.feeReservePct = -5;
        await ledger.reserve('alice', 100 * 1000);       // clamped to 0, still sane
    });

    test('the fee reserve is read live so runtime config changes take effect', async () => {
        var { ledger, config } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
            feeReservePct: 0,
        });
        config.feeReservePct = 0.5;
        await rejects(ledger.reserve('alice', 600 * 1000), 'INSUFFICIENT_BALANCE');
    });
});

// ── Reporting ──────────────────────────────────────────────────────────────

describe('reporting', () => {
    test('balanceFor reports what is actually spendable', async () => {
        var { ledger } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000), ops: sharedConn() },
        });

        assert.equal(sats(await ledger.balanceFor('alice')), 1000);
        await ledger.reserve('alice', 400 * 1000);
        assert.equal(sats(await ledger.balanceFor('alice')), 600, 'in-flight payments are not spendable twice');

        // The operator sees the pool minus allocations only. Alice's in-flight
        // payment comes out of her own allocation, which is already excluded.
        assert.equal(sats(await ledger.balanceFor('ops')), 10_000 - 1000);

        // A shared payment DOES reduce it, since nothing else withholds that.
        await ledger.reserve('ops', 500 * 1000);
        assert.equal(sats(await ledger.balanceFor('ops')), 10_000 - 1000 - 500);
    });

    test('balanceFor never goes negative when the pool is short', async () => {
        var { ledger } = setup({
            poolSats: 100,
            connections: { alice: dedicatedConn(1000), ops: sharedConn() },
        });
        assert.equal(await ledger.balanceFor('ops'), 0);
    });

    test('snapshot is internally consistent', async () => {
        var { ledger } = setup({
            poolSats: 5000,
            connections: { alice: dedicatedConn(1000), bob: dedicatedConn(500), ops: sharedConn() },
        });

        await ledger.reserve('alice', 200 * 1000);
        await ledger.reserve('ops', 300 * 1000);

        var snap = await ledger.snapshot();
        assert.equal(sats(snap.pool_msat), 5000);
        assert.equal(sats(snap.allocated_msat), 1500);
        // reserved_msat is what is withheld from the SHARED pot - the operator's
        // 300, not alice's 200, which her allocation already withholds.
        assert.equal(sats(snap.reserved_msat), 300);
        assert.equal(sats(snap.all_reserved_msat), 500, 'both payments are still in flight');
        assert.equal(snap.spendable_msat, snap.pool_msat - snap.allocated_msat - snap.reserved_msat);
        assert.equal(snap.in_flight.length, 2);
        assert.equal(snap.held_count, 0);
    });
});

// ── Input validation ───────────────────────────────────────────────────────

describe('input validation', () => {
    test('amounts must be non-negative safe integers', async () => {
        var { ledger } = setup({ poolSats: 10_000, connections: { alice: dedicatedConn(1000) } });

        for (var bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, '100', null, undefined]) {
            await rejects(ledger.reserve('alice', bad), 'INVALID_AMOUNT');
        }
    });

    test('fund and withdraw refuse a zero amount and an unknown connection', async () => {
        var { ledger } = setup({ poolSats: 10_000, connections: { alice: dedicatedConn(1000) } });
        await rejects(ledger.fund('alice', 0), 'INVALID_AMOUNT');
        await rejects(ledger.withdraw('alice', 0), 'INVALID_AMOUNT');
        await rejects(ledger.fund('nobody', 1000), 'NOT_FOUND');
        await rejects(ledger.withdraw('nobody', 1000), 'NOT_FOUND');
    });

    test('a debit larger than the balance clamps to zero and raises the alarm', async () => {
        var { ledger, connections, log } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(100) },
        });

        var id = await ledger.reserve('alice', 100 * 1000);
        await ledger.settle(id, 500 * 1000);            // routing fees blew past the reserve

        assert.equal(connections.alice.dedicated_balance_msat, 0, 'a balance never goes negative');
        assert.equal(log.entries.error.length, 1, 'and it is never silent');
        assert.match(log.entries.error[0].msg, /debit exceeds balance/);
    });

    test('releaseAll and credit on an unknown connection are no-ops', async () => {
        var { ledger } = setup({ poolSats: 1000, connections: {} });
        assert.equal(await ledger.releaseAll('nobody'), 0);
        assert.equal(await ledger.credit('nobody', 1000), 0);
    });
});

// ── Serialization ──────────────────────────────────────────────────────────

describe('serialization', () => {
    test('every mutation is serialized against every other', async () => {
        var { ledger, connections } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000) },
        });

        // Fund, withdraw, credit and a payment all racing on one connection.
        // Whatever the interleaving, the arithmetic must be exact.
        await Promise.all([
            ledger.fund('alice', 500 * 1000),
            ledger.credit('alice', 200 * 1000),
            ledger.withdraw('alice', 300 * 1000),
            ledger.reserve('alice', 100 * 1000).then(id => ledger.settle(id, 100 * 1000)),
        ]);

        // 1000 + 500 + 200 - 300 - 100
        assert.equal(sats(connections.alice.dedicated_balance_msat), 1300);
    });

    test('the ledger lock is never held across the payment call', async () => {
        var { ledger } = setup({
            poolSats: 10_000,
            connections: { alice: dedicatedConn(1000), bob: dedicatedConn(1000) },
        });

        var bobRan = false;
        var alicePaying = ledger.withReservation('alice', 100 * 1000, async () => {
            // While alice's "melt" is in flight, other ledger work must proceed.
            await ledger.reserve('bob', 100 * 1000);
            bobRan = true;
            return { settled: true, spentMsat: 100 * 1000 };
        });

        await alicePaying;
        assert.equal(bobRan, true, 'a slow mint call must not freeze the whole ledger');
    });
});
