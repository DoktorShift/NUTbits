// ── Reservation durability tests ───────────────────────────────────────────
// Run with: npm test
//
// Hold durability used to be inverted. A hold is a payment whose outcome the
// mint never confirmed - the ONE commitment that must survive a restart - and
// it was the one a restart threw away, silently freeing funds that may already
// have left the pool. These tests pin the fix:
//
//   * a reservation is durable the moment it is made, and only settle, release
//     and resolveHold remove it;
//   * whatever is still in the store at boot comes back HELD, with a reason,
//     so the operator resolves it instead of the funds quietly reappearing;
//   * ids continue past the restored ones, so resolveHold can never clear the
//     wrong commitment;
//   * an empty store, a legacy state file and a backend that cannot persist at
//     all are all handled without losing anything.
//
// The last two suites run against the real FileStore and SqliteStore, because
// "it survives a restart" is a claim about a file on disk, not about a double.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLedger } from '../ledger.js';
import { FileStore } from '../store/file-store.js';
import { encryptState } from '../store/crypto-utils.js';

// ── Fixtures ───────────────────────────────────────────────────────────────

var MINT = 'https://mint.example';
var PASS = 'a-test-passphrase';

var makeLog = () => {
    var entries = { info: [], warn: [], error: [], debug: [] };
    var record = level => (msg, data) => entries[level].push({ msg, data });
    return { entries, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
};

/**
 * A store double whose reservation table OUTLIVES the ledger built over it -
 * which is what makes a restart simulable: build a second ledger over the same
 * store and the first one's commitments are still there.
 */
var makeDurableStore = ({ poolSats = 0 } = {}) => {
    var rows = new Map();
    var calls = { set: 0, delete: 0, list: 0 };
    var store = {
        rows,
        calls,
        failNextSet: null,
        failNextDelete: null,
        failNextUpdateConnection: null,
        failList: null,
        getProofs: async url => (url === MINT && poolSats > 0 ? [{ amount: poolSats }] : []),
        updateConnection: async () => {
            if (!store.failNextUpdateConnection) return;
            var why = store.failNextUpdateConnection;
            store.failNextUpdateConnection = null;
            throw new Error(why);
        },
        listReservations: async () => {
            calls.list++;
            if (store.failList) throw new Error(store.failList);
            return [...rows.values()].map(r => ({ ...r }));
        },
        setReservation: async (id, record) => {
            calls.set++;
            if (store.failNextSet) {
                var why = store.failNextSet;
                store.failNextSet = null;
                throw new Error(why);
            }
            rows.set(Number(id), { ...record });
        },
        deleteReservation: async id => {
            calls.delete++;
            if (store.failNextDelete) {
                var reason = store.failNextDelete;
                store.failNextDelete = null;
                throw new Error(reason);
            }
            rows.delete(Number(id));
        },
    };
    return store;
};

// A store from before reservations were persisted: proofs and connections
// only. The ledger must still work, and must say that it cannot promise
// durability.
var makeLegacyStore = ({ poolSats = 0 } = {}) => ({
    getProofs: async url => (url === MINT && poolSats > 0 ? [{ amount: poolSats }] : []),
    updateConnection: async () => {},
});

var ledgerOver = (store, connections, feeReservePct) => {
    var log = makeLog();
    var ledger = createLedger({
        store,
        config: { feeReservePct: feeReservePct || 0 },
        log,
        getConnections: () => connections,
        listMints: () => [MINT],
    });
    return { ledger, log };
};

var dedicatedConn = sats => ({ dedicated: true, dedicated_balance_msat: sats * 1000 });

// ── Persistence across a restart ───────────────────────────────────────────

describe('reservations survive a restart', () => {
    test('an in-flight payment comes back instead of being forgotten', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        // First process: commits 400 sats, then dies. Nothing settles it.
        var first = ledgerOver(store, connections);
        var id = await first.ledger.reserve('alice', 400 * 1000);
        assert.equal(store.rows.size, 1, 'the commitment is durable the moment it is made');
        assert.equal(store.rows.get(id).grossMsat, 400 * 1000);
        assert.equal(store.rows.get(id).pubkey, 'alice');
        assert.equal(store.rows.get(id).held, false, 'in flight, not yet held');

        // Second process, same store. This is the restart.
        var second = ledgerOver(store, connections);
        var before = await second.ledger.snapshot();
        assert.equal(before.all_reserved_msat, 0, 'a fresh ledger starts empty');

        var outcome = await second.ledger.restore();
        assert.equal(outcome.durable, true);
        assert.equal(outcome.restored, 1);

        var after = await second.ledger.snapshot();
        assert.equal(after.all_reserved_msat, 400 * 1000, 'the funds are committed again');
        assert.equal(after.in_flight.length, 1);
        assert.equal(after.in_flight[0].id, id, 'and under the same id');
    });

    test('the restored commitment still blocks a second spend of the same funds', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        var first = ledgerOver(store, connections);
        await first.ledger.reserve('alice', 900 * 1000);

        var second = ledgerOver(store, connections);
        await second.ledger.restore();

        // Before persistence this succeeded: the restart handed the funds back
        // while the first payment may already have settled at the mint.
        var caught = null;
        try { await second.ledger.reserve('alice', 900 * 1000); } catch (e) { caught = e; }
        assert.equal(caught && caught.code, 'INSUFFICIENT_BALANCE');
        assert.equal(caught.scope, 'allocation');

        assert.equal(await second.ledger.balanceFor('alice'), 100 * 1000, 'and get_balance agrees');
    });

    test('a shared-pot payment is restored as a shared commitment', async () => {
        var store = makeDurableStore({ poolSats: 1000 });
        var connections = {};

        var first = ledgerOver(store, connections);
        await first.ledger.reserve('__api__', 600 * 1000);
        assert.equal(store.rows.get(1).pubkey, null, 'shared reservations carry no pubkey');

        var second = ledgerOver(store, connections);
        await second.ledger.restore();

        var snap = await second.ledger.snapshot();
        assert.equal(snap.reserved_msat, 600 * 1000);
        assert.equal(snap.spendable_msat, 400 * 1000, 'the operator sees only what is left');
    });

    test('settle, release and resolveHold all remove the durable record', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var { ledger } = ledgerOver(store, connections);

        var settled = await ledger.reserve('alice', 100 * 1000);
        await ledger.settle(settled, 100 * 1000);
        assert.equal(store.rows.has(settled), false, 'a settled payment must not return as a hold');

        var released = await ledger.reserve('alice', 100 * 1000);
        await ledger.release(released);
        assert.equal(store.rows.has(released), false);

        var held = await ledger.reserve('alice', 100 * 1000);
        await ledger.hold(held, 'mint timed out');
        assert.equal(store.rows.get(held).held, true, 'a hold is durable');
        await ledger.resolveHold(held, false);
        assert.equal(store.rows.size, 0, 'and resolving it clears the record');

        // A restart now finds nothing, which is the point: only unresolved
        // payments come back.
        var next = ledgerOver(store, connections);
        assert.equal((await next.ledger.restore()).restored, 0);
    });

    test('withReservation leaves a durable hold when the payment throws', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var first = ledgerOver(store, connections);

        await assert.rejects(
            first.ledger.withReservation('alice', 500 * 1000, async () => { throw new Error('socket hang up'); }),
            /socket hang up/
        );

        var second = ledgerOver(store, connections);
        var outcome = await second.ledger.restore();
        assert.equal(outcome.restored, 1);
        assert.match(outcome.holds[0].reason, /socket hang up/, 'the original reason is not thrown away');
        assert.match(outcome.holds[0].reason, /still unresolved after a restart/);
    });

    test('a revoke that re-points a reservation is persisted too', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var first = ledgerOver(store, connections);

        var id = await first.ledger.reserve('alice', 300 * 1000);
        await first.ledger.releaseAll('alice');
        assert.equal(store.rows.get(id).pubkey, null, 're-pointed at the shared pot durably');

        // Otherwise the restart would try to debit an allocation that is now
        // zero, and trip the debit alarm for funds that were never its to pay.
        connections.alice.revoked = true;
        var second = ledgerOver(store, connections);
        await second.ledger.restore();
        var resolved = await second.ledger.resolveHold(id, true, 300 * 1000);
        assert.equal(resolved.settled, true);
        assert.equal(connections.alice.dedicated_balance_msat, 0);
        assert.equal(second.log.entries.error.filter(e => /debit exceeds balance/.test(e.msg)).length, 0);
    });
});

// ── What a restored reservation looks like ─────────────────────────────────

describe('restored reservations come back held', () => {
    test('held, with a reason that says why, and only an operator clears it', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        await ledgerOver(store, connections).ledger.reserve('alice', 250 * 1000);
        assert.equal(store.rows.get(1).held, false, 'it was NOT held when the process died');

        var second = ledgerOver(store, connections);
        var outcome = await second.ledger.restore();

        assert.equal(outcome.holds.length, 1);
        assert.equal(outcome.holds[0].held, undefined, 'the report lists holds; every entry is one');
        assert.match(outcome.holds[0].reason, /outcome unknown/);
        assert.match(outcome.holds[0].reason, /restarted/);

        var snap = await second.ledger.snapshot();
        assert.equal(snap.held_count, 1, 'GET /api/v1/ledger shows it as held');
        assert.equal(snap.in_flight[0].held, true);

        // The existing resolve route is the only way out - which is the whole
        // point of coming back held rather than in flight.
        var resolved = await second.ledger.resolveHold(1, true, 250 * 1000);
        assert.equal(resolved.settled, true);
        assert.equal(connections.alice.dedicated_balance_msat, 750 * 1000);
        assert.equal(store.rows.size, 0);
    });

    test('resolving it as not settled returns the funds', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        await ledgerOver(store, connections).ledger.reserve('alice', 250 * 1000);
        var second = ledgerOver(store, connections);
        await second.ledger.restore();

        await second.ledger.resolveHold(1, false);
        assert.equal(connections.alice.dedicated_balance_msat, 1000 * 1000, 'untouched');
        assert.equal(await second.ledger.balanceFor('alice'), 1000 * 1000, 'and spendable again');
    });

    test('the durable copy is written back as held, so a second crash keeps the reason', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        await ledgerOver(store, connections).ledger.reserve('alice', 250 * 1000);
        await ledgerOver(store, connections).ledger.restore();
        assert.equal(store.rows.get(1).held, true, 'the store now agrees it is held');

        var third = ledgerOver(store, connections);
        var outcome = await third.ledger.restore();
        assert.equal(outcome.restored, 1, 'still there after a second restart');
        assert.match(outcome.holds[0].reason, /outcome unknown/);
    });

    test('the restart note is appended once, not once per restart', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        var first = ledgerOver(store, connections);
        var id = await first.ledger.reserve('alice', 250 * 1000);
        await first.ledger.hold(id, 'mint timed out');

        var reason = '';
        for (var i = 0; i < 5; i++) {
            reason = (await ledgerOver(store, connections).ledger.restore()).holds[0].reason;
        }
        assert.equal(reason, 'mint timed out (still unresolved after a restart)');
    });

    test('restore is idempotent - calling it twice does not double-commit', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };

        await ledgerOver(store, connections).ledger.reserve('alice', 250 * 1000);
        var second = ledgerOver(store, connections);
        await second.ledger.restore();
        var again = await second.ledger.restore();

        assert.equal(again.restored, 0, 'nothing new to restore');
        var snap = await second.ledger.snapshot();
        assert.equal(snap.all_reserved_msat, 250 * 1000, 'and the amount did not double');
    });

    test('a corrupt committed amount is held on the net figure, never on zero', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        store.rows.set(7, { id: 7, pubkey: 'alice', grossMsat: NaN, netMsat: 200 * 1000, createdAt: Date.now(), held: false, reason: null });

        var { ledger, log } = ledgerOver(store, connections);
        var outcome = await ledger.restore();

        assert.equal(outcome.restored, 1);
        assert.equal(outcome.holds[0].sats, 200, 'falls back rather than committing nothing');
        assert.equal(log.entries.error.filter(e => /unusable committed amount/.test(e.msg)).length, 1, 'and says so');
    });

    test('a row with an unusable id is refused rather than colliding with a real one', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        store.rows.set(0, { id: 'not-a-number', pubkey: null, grossMsat: 1000, netMsat: 1000, createdAt: 1, held: true, reason: 'x' });

        var { ledger, log } = ledgerOver(store, {});
        assert.equal((await ledger.restore()).restored, 0);
        assert.equal(log.entries.error.filter(e => /unusable id/.test(e.msg)).length, 1);
    });
});

// ── Id continuation ────────────────────────────────────────────────────────

describe('reservation ids continue past the restored ones', () => {
    test('a new payment never reuses a restored id', async () => {
        var store = makeDurableStore({ poolSats: 100_000 });
        var connections = { alice: dedicatedConn(10_000) };

        // Three payments in flight when the process died: ids 1, 2, 3.
        var first = ledgerOver(store, connections);
        await first.ledger.reserve('alice', 100 * 1000);
        await first.ledger.reserve('alice', 100 * 1000);
        var third = await first.ledger.reserve('alice', 100 * 1000);
        assert.equal(third, 3);

        var second = ledgerOver(store, connections);
        await second.ledger.restore();

        var fresh = await second.ledger.reserve('alice', 100 * 1000);
        assert.equal(fresh, 4, 'the counter continues, it does not restart at 1');

        var snap = await second.ledger.snapshot();
        assert.equal(snap.in_flight.length, 4, 'four distinct commitments');
        assert.equal(new Set(snap.in_flight.map(r => r.id)).size, 4);
    });

    test('a gap in the restored ids does not pull the counter back', async () => {
        var store = makeDurableStore({ poolSats: 100_000 });
        var connections = { alice: dedicatedConn(10_000) };
        // Ids 1 and 2 settled before the crash; only 3 and 9 are still open.
        store.rows.set(9, { id: 9, pubkey: 'alice', grossMsat: 1000, netMsat: 1000, createdAt: Date.now(), held: false, reason: null });
        store.rows.set(3, { id: 3, pubkey: 'alice', grossMsat: 1000, netMsat: 1000, createdAt: Date.now(), held: false, reason: null });

        var { ledger } = ledgerOver(store, connections);
        await ledger.restore();

        assert.equal(await ledger.reserve('alice', 1000), 10, 'past the highest, not the last read');
    });

    test('resolving a restored hold cannot clear a new payment by id collision', async () => {
        var store = makeDurableStore({ poolSats: 100_000 });
        var connections = { alice: dedicatedConn(10_000) };

        await ledgerOver(store, connections).ledger.reserve('alice', 500 * 1000);
        var second = ledgerOver(store, connections);
        await second.ledger.restore();
        var live = await second.ledger.reserve('alice', 500 * 1000);

        await second.ledger.resolveHold(1, false);
        var snap = await second.ledger.snapshot();
        assert.equal(snap.in_flight.length, 1);
        assert.equal(snap.in_flight[0].id, live, 'the live payment is untouched');
        assert.equal(store.rows.has(live), true);
    });
});

// ── Empty and legacy stores ────────────────────────────────────────────────

describe('empty and legacy stores', () => {
    test('an empty store restores nothing and reports nothing', async () => {
        var store = makeDurableStore({ poolSats: 1000 });
        var { ledger, log } = ledgerOver(store, {});

        var outcome = await ledger.restore();
        assert.deepEqual(outcome, { durable: true, restored: 0, holds: [] });
        assert.equal(log.entries.error.length, 0, 'a clean boot is silent');
        assert.equal(log.entries.warn.length, 0);
    });

    test('a store with no reservation support still works, and says it cannot promise durability', async () => {
        var store = makeLegacyStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var { ledger, log } = ledgerOver(store, connections);

        var outcome = await ledger.restore();
        assert.equal(outcome.durable, false);
        assert.equal(outcome.restored, 0);
        assert.equal(log.entries.warn.length, 1, 'the operator is told, once');
        assert.match(log.entries.warn[0].msg, /cannot persist reservations/);

        // And the in-memory invariant is unaffected - payments still work.
        var id = await ledger.reserve('alice', 400 * 1000);
        await ledger.settle(id, 400 * 1000);
        assert.equal(connections.alice.dedicated_balance_msat, 600 * 1000);
        assert.equal(log.entries.warn.length, 1, 'and not told again on every payment');
    });

    test('a store that cannot be read is reported, not silently treated as empty', async () => {
        var store = makeDurableStore({ poolSats: 1000 });
        store.failList = 'database is locked';

        var { ledger, log } = ledgerOver(store, {});
        var outcome = await ledger.restore();

        assert.equal(outcome.durable, true);
        assert.equal(outcome.restored, 0);
        assert.equal(outcome.error, 'database is locked');
        assert.match(log.entries.error[0].msg, /could not read persisted reservations/);
    });

    test('a reservation the store refuses does not authorise a payment', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var { ledger } = ledgerOver(store, connections);

        store.failNextSet = 'disk full';
        await assert.rejects(ledger.reserve('alice', 400 * 1000), /disk full/);

        var snap = await ledger.snapshot();
        assert.equal(snap.all_reserved_msat, 0, 'nothing is committed in memory either');
        assert.equal(store.rows.size, 0);

        // The next attempt, with the store healthy again, goes through.
        var id = await ledger.reserve('alice', 400 * 1000);
        assert.equal(store.rows.has(id), true);
    });

    test('a debit that fails leaves the record behind, not funds it has already spent', async () => {
        // Ordering: the durable record is removed AFTER the debit it stands
        // for. Dropping it first and then failing to debit would leave the
        // allocation holding sats that have left the pool, and say nothing.
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var first = ledgerOver(store, connections);

        var id = await first.ledger.reserve('alice', 400 * 1000);
        store.failNextUpdateConnection = 'connection row is gone';
        await assert.rejects(first.ledger.settle(id, 400 * 1000), /connection row is gone/);

        var second = ledgerOver(store, connections);
        var outcome = await second.ledger.restore();
        assert.equal(outcome.restored, 1, 'the commitment is still resolvable');
        assert.equal(outcome.holds[0].sats, 400);
    });

    test('a failed delete never strands the payment - it returns as a hold', async () => {
        var store = makeDurableStore({ poolSats: 10_000 });
        var connections = { alice: dedicatedConn(1000) };
        var first = ledgerOver(store, connections);

        var id = await first.ledger.reserve('alice', 400 * 1000);
        store.failNextDelete = 'disk full';
        await first.ledger.settle(id, 400 * 1000);

        // The debit happened and settle did not throw.
        assert.equal(connections.alice.dedicated_balance_msat, 600 * 1000);
        assert.match(first.log.entries.error[0].msg, /could not remove a settled reservation/);

        // The stale row comes back as a hold - visible and resolvable, which is
        // the direction to fail in.
        var second = ledgerOver(store, connections);
        assert.equal((await second.ledger.restore()).restored, 1);
    });
});

// ── FileStore: the real backend, on disk ───────────────────────────────────

describe('FileStore reservations', () => {
    var tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-res-')), 'state.enc');

    test('a state file written by the old code loads, with no reservations', async () => {
        var file = tmpFile();
        // Exactly what the previous version wrote: no `reservations` key.
        fs.writeFileSync(file, encryptState(PASS, JSON.stringify({
            proofs: [],
            mints: { [MINT]: { proofs: [{ amount: 21, secret: 's1', id: 'k', C: 'c' }], lastHealthy: 1 } },
            activeMintUrl: MINT,
            nostr_state: { nwc_info: { alice: { dedicated: true, dedicated_balance_msat: 5000, mymint: MINT } } },
            counters: { keyset: 7 },
            dailySpend: { 'alice:2026-01-01': 3 },
        })), { mode: 0o600 });

        var store = new FileStore({ stateFile: file, passphrase: PASS });
        await store.init();

        assert.deepEqual(await store.listReservations(), [], 'an old wallet had nothing committed');
        assert.equal((await store.getProofs(MINT)).length, 1, 'and loses nothing on the way in');
        assert.equal((await store.getConnection('alice')).dedicated_balance_msat, 5000);
        assert.equal(await store.getCounter('keyset'), 7);
        assert.equal(await store.getDailySpend('alice', '2026-01-01'), 3);

        // Writing a reservation upgrades the file in place; the old data stays.
        await store.setReservation(1, { id: 1, pubkey: 'alice', grossMsat: 1000, netMsat: 900, createdAt: 5, held: true, reason: 'timeout' });
        await store.close();

        var reopened = new FileStore({ stateFile: file, passphrase: PASS });
        await reopened.init();
        assert.equal((await reopened.listReservations()).length, 1);
        assert.equal((await reopened.getProofs(MINT)).length, 1);
        assert.equal(await reopened.getCounter('keyset'), 7);
    });

    test('reservations round-trip through the encrypted file', async () => {
        var file = tmpFile();
        var store = new FileStore({ stateFile: file, passphrase: PASS });
        await store.init();

        await store.setReservation(1, { id: 1, pubkey: 'alice', grossMsat: 1000, netMsat: 900, createdAt: 42, held: false, reason: null });
        await store.setReservation(2, { id: 2, pubkey: null, grossMsat: 2000, netMsat: 2000, createdAt: 43, held: true, reason: 'mint timed out' });
        await store.deleteReservation(1);

        var reopened = new FileStore({ stateFile: file, passphrase: PASS });
        await reopened.init();
        var rows = await reopened.listReservations();

        assert.equal(rows.length, 1, 'the deleted one is gone');
        assert.deepEqual(rows[0], { id: 2, pubkey: null, grossMsat: 2000, netMsat: 2000, createdAt: 43, held: true, reason: 'mint timed out' });
        // Nothing readable without the passphrase - the whole file is encrypted.
        assert.equal(fs.readFileSync(file).includes(Buffer.from('mint timed out')), false);
    });

    test('a whole ledger restart, over a real file on disk', async () => {
        var file = tmpFile();
        var connections = { alice: { dedicated: true, dedicated_balance_msat: 1000 * 1000 } };

        var store = new FileStore({ stateFile: file, passphrase: PASS });
        await store.init();
        await store.setProofs(MINT, [{ amount: 10_000, secret: 's', id: 'k', C: 'c' }]);
        var first = createLedger({
            store, config: { feeReservePct: 0 }, log: makeLog(),
            getConnections: () => connections, listMints: () => [MINT],
        });
        var id = await first.reserve('alice', 400 * 1000);
        await first.hold(id, 'mint never answered');
        await store.close();

        // New process, same file.
        var reopened = new FileStore({ stateFile: file, passphrase: PASS });
        await reopened.init();
        var log = makeLog();
        var second = createLedger({
            store: reopened, config: { feeReservePct: 0 }, log,
            getConnections: () => connections, listMints: () => [MINT],
        });
        var outcome = await second.restore();

        assert.equal(outcome.restored, 1);
        assert.match(outcome.holds[0].reason, /mint never answered/, 'the hold reason survived the crash');
        assert.equal((await second.snapshot()).held_count, 1);
        assert.equal(await second.balanceFor('alice'), 600 * 1000, 'the funds are still committed');
    });
});

// ── SqliteStore: schema, migration and round trip ──────────────────────────

var loadSqlite = async () => {
    try {
        var mod = await import('../store/sqlite-store.js');
        await import('better-sqlite3');
        return mod.SqliteStore;
    } catch (e) {
        return null;
    }
};

describe('SqliteStore reservations', () => {
    var tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-res-db-')), 'state.db');
    // stateFile points at a path that does not exist, so the .enc import path
    // stays out of the way.
    var open = async (SqliteStore, dbPath) => {
        var store = new SqliteStore({ sqlitePath: dbPath, passphrase: PASS, stateFile: dbPath + '.absent.enc' });
        await store.init();
        return store;
    };

    test('a fresh database is created at the current schema version', async t => {
        var SqliteStore = await loadSqlite();
        if (!SqliteStore) return t.skip('better-sqlite3 not installed');

        var dbPath = tmpDb();
        var store = await open(SqliteStore, dbPath);
        assert.deepEqual(await store.listReservations(), []);
        await store.close();

        var Database = (await import('better-sqlite3')).default;
        var db = new Database(dbPath);
        assert.equal(db.prepare("SELECT value FROM config WHERE key = 'schema_version'").get().value, '2');
        db.close();
    });

    test('a version 1 database upgrades in place, keeping its data', async t => {
        var SqliteStore = await loadSqlite();
        if (!SqliteStore) return t.skip('better-sqlite3 not installed');

        var dbPath = tmpDb();

        // Build a real wallet at the current version, then wind it back to what
        // v1 looked like: no reservations table, marker at 1. Encryption is
        // untouched, so this is exactly what an existing wallet presents.
        var seeded = await open(SqliteStore, dbPath);
        await seeded.setProofs(MINT, [{ amount: 21, secret: 's1', id: 'k', C: 'c' }]);
        await seeded.setConnection('alice', { dedicated: true, dedicated_balance_msat: 5000, balance: 5000, user_pubkey: 'u', mymint: MINT });
        await seeded.setTx('alice', 'hash1', { type: 'outgoing', amount: 1000, paid: false, created_at: 1, settled_at: null });
        await seeded.setCounter('keyset', 7);
        await seeded.close();

        var Database = (await import('better-sqlite3')).default;
        var raw = new Database(dbPath);
        raw.exec('DROP TABLE reservations;');
        raw.prepare("UPDATE config SET value = '1' WHERE key = 'schema_version'").run();
        raw.close();

        var upgraded = await open(SqliteStore, dbPath);

        assert.deepEqual(await upgraded.listReservations(), [], 'the table is back and empty');
        assert.equal((await upgraded.getProofs(MINT)).length, 1, 'proofs kept');
        assert.equal((await upgraded.getConnection('alice')).balance, 5000, 'connections kept');
        assert.equal((await upgraded.getTx('alice', 'hash1')).amount, 1000, 'transactions kept');
        assert.equal(await upgraded.getCounter('keyset'), 7, 'counters kept');
        await upgraded.close();

        var check = new Database(dbPath);
        assert.equal(check.prepare("SELECT value FROM config WHERE key = 'schema_version'").get().value, '2', 'and the marker moved');
        check.close();

        // Opening again is a no-op, not a repeated migration.
        var again = await open(SqliteStore, dbPath);
        assert.equal((await again.getProofs(MINT)).length, 1);
        await again.close();
    });

    test('switching backends carries open reservations across', async t => {
        var SqliteStore = await loadSqlite();
        if (!SqliteStore) return t.skip('better-sqlite3 not installed');

        // A file-backend wallet with a payment in flight, then the operator
        // switches to SQLite. The commitment must not be lost in the move.
        var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-res-mig-'));
        var encFile = path.join(dir, 'state.enc');
        var fileStore = new FileStore({ stateFile: encFile, passphrase: PASS });
        await fileStore.init();
        await fileStore.setProofs(MINT, [{ amount: 21, secret: 's1', id: 'k', C: 'c' }]);
        await fileStore.setReservation(4, { id: 4, pubkey: 'alice', grossMsat: 7000, netMsat: 6000, createdAt: 9, held: true, reason: 'mint timed out' });
        await fileStore.close();

        var store = new SqliteStore({ sqlitePath: path.join(dir, 'state.db'), passphrase: PASS, stateFile: encFile });
        await store.init();

        var rows = await store.listReservations();
        assert.equal(rows.length, 1, 'the commitment came across');
        assert.deepEqual(rows[0], { id: 4, pubkey: 'alice', grossMsat: 7000, netMsat: 6000, createdAt: 9, held: true, reason: 'mint timed out' });
        await store.close();
    });

    test('reservations round-trip, and a restart restores them held', async t => {
        var SqliteStore = await loadSqlite();
        if (!SqliteStore) return t.skip('better-sqlite3 not installed');

        var dbPath = tmpDb();
        var connections = { alice: { dedicated: true, dedicated_balance_msat: 1000 * 1000 } };

        var store = await open(SqliteStore, dbPath);
        await store.setProofs(MINT, [{ amount: 10_000, secret: 's', id: 'k', C: 'c' }]);
        var first = createLedger({
            store, config: { feeReservePct: 0 }, log: makeLog(),
            getConnections: () => connections, listMints: () => [MINT],
        });
        var kept = await first.reserve('alice', 400 * 1000);
        var gone = await first.reserve('alice', 100 * 1000);
        await first.settle(gone, 100 * 1000);
        await store.close();

        var reopened = await open(SqliteStore, dbPath);
        var second = createLedger({
            store: reopened, config: { feeReservePct: 0 }, log: makeLog(),
            getConnections: () => connections, listMints: () => [MINT],
        });
        var outcome = await second.restore();

        assert.equal(outcome.restored, 1, 'only the unresolved one comes back');
        assert.equal(outcome.holds[0].id, kept);
        assert.equal(outcome.holds[0].sats, 400);
        assert.equal((await second.snapshot()).held_count, 1);
        assert.equal(await second.reserve('alice', 1000), kept + 1, 'ids continue past it');

        await second.resolveHold(kept, false);
        assert.equal((await reopened.listReservations()).filter(r => r.id === kept).length, 0);
        await reopened.close();
    });
});
