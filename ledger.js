// ── NUTbits Ledger ─────────────────────────────────────────────────────────
//
// The single owner of the allocation invariant. Precisely:
//
//     Σ dedicated_balance_msat (live)  +  Σ SHARED reservations  ≤  pool
//     and, per dedicated connection,  reserved_i  ≤  allocation_i
//
// A dedicated connection's reservation is carved OUT of its allocation, not
// added on top - so it must not be subtracted from the shared pot as well.
// Counting it twice would make the operator's spendable figure drop by the
// amount of someone else's in-flight payment.
//
// NUTbits holds ONE pool of ecash proofs. Dedicated connections hold a
// bookkeeping claim on part of that pool (`dedicated_balance_msat`); everyone
// else - non-dedicated connections, and the operator via CLI/TUI/GUI - spends
// what is left. Nothing physically separates the two, so the claim is only
// worth what enforces it. This module is that enforcement, and it is the ONLY
// code permitted to write `dedicated_balance_msat`.
//
// WHY RESERVATIONS. A payment is check → melt → debit, and the melt is a
// multi-second round trip to the mint. Debiting afterwards means two payments
// can both pass the check and both go out. So the balance is committed up
// front, as a reservation, and only converted into a debit once the mint has
// answered. Reservations count against availability everywhere, which is what
// makes the invariant hold across the whole window.
//
// LOCKING. One mutex guards every read-modify-write. It is held for
// microseconds plus a store write - NEVER across a mint call. That is
// affordable because melts already serialize on the per-mint payment lock in
// nutbits.js, so this adds no contention that was not already there. Lock
// order is always ledger → store, never the reverse, so it cannot deadlock.
//
// STATE OWNERSHIP. The in-memory `nwc_info` map is the working copy and the
// read source; the store is the durable copy. Every mutation here writes both,
// in that order. This is deliberate: FileStore hands out objects that share
// references with its own state while the SQL backends hand out fresh copies,
// so writing only one of the two behaves differently per backend.
//
// DURABILITY. Reservations are written to the store as well as held in memory.
// The reason is that hold durability was inverted: a hold is a payment whose
// outcome the mint never confirmed, so it is precisely the commitment that
// must survive a restart - and it was the one a restart discarded, silently
// freeing funds that may already have left. Now `reserve` writes the record
// before the payment is allowed to proceed, `hold` updates it, and only
// `settle`, `release` and `resolveHold` remove it. Whatever is still in the
// store at boot is by definition an unknown outcome, so `restore()` brings it
// back HELD - the operator resolves it through
// POST /api/v1/ledger/holds/:id/resolve rather than having it quietly vanish.
//
// This is still ONE process. The reservations are durable; the locks are not
// cluster locks, so two instances against one backend remains unsupported.
// See docs/DATABASE.md.

import { sumProofs } from '@cashu/cashu-ts';

import { createMutex } from './lib/mutex.js';

// ── Errors ─────────────────────────────────────────────────────────────────

// Carries structured fields so each interface can compose its own wording.
// `code` doubles as the NIP-47 error code where the names line up.
export class LedgerError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'LedgerError';
        this.code = code;
        if (details) Object.assign(this, details);
    }
}

// ── Helpers ────────────────────────────────────────────────────────────────

var MAX_MSAT = Number.MAX_SAFE_INTEGER;

// Money must be a non-negative, exactly representable integer. Anything else
// is a bug upstream and is refused here rather than quietly corrupting a
// balance.
var assertMsat = (value, label) => {
    if (!Number.isInteger(value) || value < 0 || value > MAX_MSAT) {
        throw new LedgerError('INVALID_AMOUNT', `${label} must be a non-negative integer msat, got ${value}`);
    }
    return value;
};

// A number read back from storage is not to be trusted: it survived a crash,
// and on MySQL it may arrive as a string. Returns it only if it is a
// non-negative, exactly representable integer - otherwise null, so the caller
// has to decide what an unusable value means rather than inheriting a NaN.
var usableNumber = value => {
    var n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= MAX_MSAT ? n : null;
};

// Throw values are not guaranteed to be Errors.
// Extraction only - bounding is clipReason's job, applied where the text is
// stored or served.
var errorText = e => {
    if (e && typeof e.message === 'string' && e.message) return e.message;
    try { return String(e); } catch (_) { return 'unknown error'; }
};

var mask = pubkey => (typeof pubkey === 'string' && pubkey.length > 8 ? pubkey.slice(0, 8) + '...' : String(pubkey));

// A hold reason is free text derived from whatever the mint or the runtime
// threw. It is already operator-visible (logs, GET /api/v1/ledger), but it is
// also unbounded, and it is now written to a database column. Clip it.
var MAX_REASON = 300;
var clipReason = reason => {
    var text = String(reason == null ? '' : reason);
    return text.length > MAX_REASON ? text.slice(0, MAX_REASON - 1) + '…' : text;
};

// Why a restored reservation is held rather than released.
var RESTART_REASON = 'process restarted while the payment was in flight - outcome unknown';
var RESTART_SUFFIX = ' (still unresolved after a restart)';

// Carry forward what the previous process knew, and note that a restart has
// not resolved it. Appended at most once however many restarts it survives -
// otherwise the note would grow until it crowded out the reason itself.
var restartReason = previous => {
    if (!previous) return RESTART_REASON;
    return previous.endsWith(RESTART_SUFFIX) ? previous : previous + RESTART_SUFFIX;
};

/**
 * Build the ledger.
 *
 * @param {object}   deps
 * @param {object}   deps.store            storage backend (see store/index.js)
 * @param {object}   deps.config           live config object - read, never copied,
 *                                         so runtime config changes take effect
 * @param {object}   deps.log              logger with info/warn/error/debug
 * @param {Function} deps.getConnections   () => the live nwc_info map
 * @param {Function} deps.listMints        () => array of configured mint URLs
 */
export function createLedger({ store, config, log, getConnections, listMints }) {
    var withLedgerLock = createMutex();

    // reservationId -> { id, pubkey|null, grossMsat, netMsat, createdAt, held, reason }
    // `pubkey` is set only for dedicated connections; a null pubkey means the
    // reservation is charged to the shared pot.
    var reservations = new Map();
    var nextReservationId = 1;

    // ── Derived quantities ─────────────────────────────────────────────────
    // All of these are called with the ledger lock held.

    // The pool is every configured mint, not just the active one. Allocations
    // are backed by all the ecash we hold, and this keeps the figure stable
    // across a mint failover. Whether a specific payment can be melted RIGHT
    // NOW is a separate question that payInvoice answers against the active
    // mint, with its own check.
    // Returns the per-mint breakdown as well as the total, so callers that need
    // both do not decrypt every proof twice.
    var poolByMint = async () => {
        var mints = [];
        var totalSats = 0;
        for (var url of listMints()) {
            var proofs = await store.getProofs(url);
            var sats = sumProofs(proofs);
            totalSats += sats;
            mints.push({ url, sats, proofs: proofs.length });
        }
        return { mints, msat: totalSats * 1000 };
    };

    var poolMsat = async () => (await poolByMint()).msat;

    var allocatedMsat = () => {
        var total = 0;
        var conns = getConnections();
        for (var pubkey in conns) {
            var info = conns[pubkey];
            if (info && info.dedicated && !info.revoked) total += allocationOf(info);
        }
        return total;
    };

    // Committed by one dedicated connection, out of its own allocation.
    var reservedMsat = pubkey => {
        var total = 0;
        for (var reservation of reservations.values()) {
            if (reservation.pubkey === pubkey) total += reservation.grossMsat;
        }
        return total;
    };

    // Committed against the shared pot - the operator and non-dedicated
    // connections. Dedicated reservations are excluded on purpose: their funds
    // are already withheld from the shared pot by the allocation they sit in.
    var sharedReservedMsat = () => {
        var total = 0;
        for (var reservation of reservations.values()) {
            if (!reservation.pubkey) total += reservation.grossMsat;
        }
        return total;
    };

    // The fee reserve is a haircut on what a single payment may commit, so that
    // routing fees returned by the mint cannot push a balance negative. Read
    // live: NUTBITS_FEE_RESERVE_PCT is hot-reloadable via POST /api/v1/config.
    // Clamped defensively - config validation is the real guard, this only
    // ensures a bad value can never produce a division by zero.
    var feeReserve = () => {
        var pct = Number(config.feeReservePct) || 0;
        if (!(pct >= 0)) return 0;
        return pct > 0.5 ? 0.5 : pct;
    };

    // Reserve the payment grossed up by the fee reserve. This reproduces the
    // historical check `balance * (1 - pct) >= needed` exactly, expressed as a
    // reservation instead of a bare comparison.
    var grossUp = netMsat => Math.ceil(netMsat / (1 - feeReserve()));

    // A stored balance is not guaranteed to be a number. State written before
    // make_invoice validated its amount could hold a string, and `(x || 0) + '1000'`
    // concatenates rather than adds - so ONE such record turns every sum below
    // into a string and silently breaks every comparison in this file. Coerce on
    // read; writeBalance always stores a number, so the first mutation makes the
    // correction durable.
    var allocationOf = conn => {
        if (!conn) return 0;
        var value = Number(conn.dedicated_balance_msat);
        if (!Number.isInteger(value) || value < 0 || value > MAX_MSAT) return 0;
        return value;
    };

    var connectionOf = pubkey => (pubkey ? getConnections()[pubkey] : null) || null;
    var isDedicated = conn => !!(conn && conn.dedicated && !conn.revoked);

    var shortfall = (scope, availableMsat, neededMsat) => new LedgerError(
        'INSUFFICIENT_BALANCE',
        `insufficient ${scope}: ${Math.max(0, Math.floor(availableMsat / 1000))} sats available, ` +
        `${Math.ceil(neededMsat / 1000)} sats needed`,
        { scope, availableMsat: Math.max(0, availableMsat), neededMsat }
    );

    // ── Persistence ────────────────────────────────────────────────────────
    // Called with the lock held. Writes the working copy and the durable copy
    // together; see STATE OWNERSHIP above for why both are required.

    var writeBalance = async (pubkey, msat) => {
        var conn = connectionOf(pubkey);
        if (!conn) return 0;
        conn.dedicated_balance_msat = msat;
        conn.balance = msat;
        await store.updateConnection(pubkey, { dedicated_balance_msat: msat, balance: msat });
        return msat;
    };

    // ── Reservation persistence ────────────────────────────────────────────
    // Also called with the lock held, and never across a mint call: every one
    // of these is a single store write on a path that already touched the
    // store, or on a path where a missing durable record is the bug.

    // A backend that predates reservation persistence is refused nothing - it
    // just cannot make the commitment durable, and must say so. All three
    // shipped backends implement these three methods; this guard exists so a
    // partial store double, or a backend added later that forgets them, fails
    // loudly instead of quietly losing the record.
    var durable = !!(store
        && typeof store.setReservation === 'function'
        && typeof store.deleteReservation === 'function'
        && typeof store.listReservations === 'function');
    var warnedNotDurable = false;
    var warnNotDurable = () => {
        if (warnedNotDurable) return;
        warnedNotDurable = true;
        log.warn('LEDGER: this store cannot persist reservations - a crash mid-payment will forget committed funds');
    };

    // The durable shape of a reservation. Deliberately identical to the
    // in-memory one minus nothing: there are no secrets in it - an id, a public
    // connection key, two amounts, a timestamp and a reason string the API
    // already hands out - so no backend needs to encrypt it.
    var recordOf = reservation => ({
        id: reservation.id,
        pubkey: reservation.pubkey,
        grossMsat: reservation.grossMsat,
        netMsat: reservation.netMsat,
        createdAt: reservation.createdAt,
        held: reservation.held,
        reason: reservation.reason,
    });

    // `reserve` is the one transition where a failed write MUST refuse: nothing
    // has moved yet, and an in-flight payment with no durable record is exactly
    // the gap this exists to close. Let it throw.
    var persistNewReservation = async reservation => {
        if (!durable) return warnNotDurable();
        await store.setReservation(reservation.id, recordOf(reservation));
    };

    // Every later transition is past the point of no return, so a failed write
    // must not throw - `settle` and `hold` in particular are called where a
    // throw would strand the commitment or replace the original error. Leaving
    // the row behind is safe: the next boot restores it as a hold, keeping the
    // funds committed until an operator says otherwise.
    var persistReservation = async reservation => {
        if (!durable) return warnNotDurable();
        try {
            await store.setReservation(reservation.id, recordOf(reservation));
        } catch (e) {
            log.error('LEDGER: could not persist a reservation change', { id: reservation.id, error: errorText(e) });
        }
    };

    // A failed delete leaves a row that comes back as a hold - visible and
    // resolvable, which is the direction to fail in.
    var forgetReservation = async id => {
        if (!durable) return warnNotDurable();
        try {
            await store.deleteReservation(id);
        } catch (e) {
            log.error('LEDGER: could not remove a settled reservation record, it will return as a hold', {
                id, error: errorText(e),
            });
        }
    };

    var debit = async (pubkey, msat) => {
        var conn = connectionOf(pubkey);
        if (!conn) {
            log.warn('LEDGER: debit for unknown connection ignored', { pubkey: mask(pubkey), msat });
            return 0;
        }
        var next = allocationOf(conn) - msat;
        if (next < 0) {
            // Reservations are supposed to make this unreachable. If it happens
            // the ledger has a bug, or actual routing fees exceeded the fee
            // reserve. Clamp so a payment daemon does not die mid-flight, but
            // never silently - this line is the alarm.
            log.error('LEDGER: debit exceeds balance, clamping to zero', {
                pubkey: mask(pubkey),
                balance_msat: conn.dedicated_balance_msat || 0,
                debit_msat: msat,
                shortfall_msat: -next,
            });
            next = 0;
        }
        return writeBalance(pubkey, next);
    };

    // ── Reservations ───────────────────────────────────────────────────────

    /**
     * Commit funds for an outgoing payment.
     *
     * Prefer `withReservation`, which cannot leak a reservation. Use this
     * directly only where the payment call cannot be expressed as a callback.
     *
     * @param {string|null} pubkey    connection spending, or null for the shared pot
     * @param {number}      netMsat   payment amount plus service fee, excluding routing fees
     * @returns {Promise<number>} reservation id
     * @throws {LedgerError} INSUFFICIENT_BALANCE with `scope` 'allocation' or 'pool'
     */
    var reserve = (pubkey, netMsat) => withLedgerLock(async () => {
        assertMsat(netMsat, 'netMsat');
        var conn = connectionOf(pubkey);
        // A revoked connection is neither dedicated nor a shared spender. Without
        // this it would fall through to the shared branch and be handed the whole
        // unallocated pool. handleEvent already refuses revoked connections, but
        // the ledger owns this rule and must not depend on a caller enforcing it.
        if (conn && conn.revoked) throw new LedgerError('REVOKED', 'connection is revoked');
        var dedicated = isDedicated(conn);
        var grossMsat = grossUp(netMsat);

        // A dedicated connection spends from its own allocation, and only what
        // is not already committed by an in-flight payment of its own.
        if (dedicated) {
            var ownAvailable = allocationOf(conn) - reservedMsat(pubkey);
            if (grossMsat > ownAvailable) throw shortfall('allocation', ownAvailable, grossMsat);
        }

        // Every payment, dedicated or not, must also be backed by real proofs
        // that no one else has a claim on. A dedicated connection's own
        // allocation is already backed, so it is not subtracted again here;
        // a shared spender must clear every allocation.
        // A dedicated payment is already backed by its own allocation, so only
        // the shared commitments are subtracted. A shared payment must clear
        // every allocation as well.
        var pool = await poolMsat();
        var poolAvailable = pool - sharedReservedMsat() - (dedicated ? 0 : allocatedMsat());
        if (grossMsat > poolAvailable) throw shortfall('pool', poolAvailable, grossMsat);

        var id = nextReservationId++;
        var reservation = {
            id,
            pubkey: dedicated ? pubkey : null,
            grossMsat,
            netMsat,
            createdAt: Date.now(),
            held: false,
            reason: null,
        };
        // Durable copy FIRST, and this one is allowed to throw. A commitment
        // the store never accepted must not authorise a payment: the whole
        // point of the record is to outlive the process that made it.
        await persistNewReservation(reservation);
        reservations.set(id, reservation);
        log.debug('LEDGER: reserved', { id, pubkey: mask(pubkey), sats: Math.ceil(grossMsat / 1000) });
        return id;
    });

    /**
     * The mint confirmed the payment. Converts the reservation into a debit of
     * what was actually spent (amount + routing fees + service fee), which may
     * differ from what was reserved.
     */
    var settle = (id, actualMsat) => withLedgerLock(async () => {
        var reservation = reservations.get(id);
        if (!reservation) {
            log.warn('LEDGER: settle for unknown reservation ignored', { id });
            return;
        }
        // Release the reservation FIRST, and never throw. The money has already
        // moved; refusing to record it would strand the commitment with no way
        // to clear it, which is strictly worse than recording an estimate.
        reservations.delete(id);
        if (!Number.isInteger(actualMsat) || actualMsat < 0 || actualMsat > MAX_MSAT) {
            log.error('LEDGER: settle called with an unusable amount, falling back to the reserved amount', {
                id, actualMsat, fallback_msat: reservation.netMsat,
            });
            actualMsat = reservation.netMsat;
        }
        // A shared-pot payment needs no debit: the proofs left the pool, and the
        // pool is read live. Only allocations are bookkeeping.
        if (reservation.pubkey) await debit(reservation.pubkey, actualMsat);
        // The durable record goes LAST, after the debit it is standing in for.
        // If the debit threw, the row survives and the next boot brings it back
        // as a hold - which is recoverable. Dropping it first and then failing
        // to debit would leave the allocation holding funds it has spent, and
        // say nothing.
        await forgetReservation(id);
        log.debug('LEDGER: settled', { id, sats: Math.floor(actualMsat / 1000) });
    });

    /** The mint confirmed nothing moved. Hands the funds straight back. */
    var release = id => withLedgerLock(async () => {
        if (!reservations.delete(id)) return;
        await forgetReservation(id);
        log.debug('LEDGER: released', { id });
    });

    /**
     * The outcome is unknown - a timeout, or a melt quote that is neither PAID
     * nor UNPAID. The funds STAY committed: handing them back would let them be
     * spent a second time if the payment did in fact settle. This also offsets
     * payInvoice restoring proofs that may already be spent, keeping an equal
     * amount unavailable until an operator resolves it.
     */
    var hold = (id, reason) => withLedgerLock(async () => {
        var reservation = reservations.get(id);
        if (!reservation) return;
        reservation.held = true;
        reservation.reason = clipReason(reason || 'unknown');
        // A hold is the reservation that most needs to outlive this process, so
        // the durable copy is updated too. A failed write does not throw here:
        // hold is called from a catch block, and the funds stay committed in
        // memory either way.
        await persistReservation(reservation);
        log.error('LEDGER: payment outcome unknown, funds stay committed', {
            id,
            pubkey: reservation.pubkey ? mask(reservation.pubkey) : 'shared',
            sats: Math.ceil(reservation.grossMsat / 1000),
            reason: reservation.reason,
        });
    });

    /**
     * Operator resolution for a held reservation, once they have checked the
     * mint. `settled: true` debits the connection and clears it; `false`
     * returns the funds.
     */
    var resolveHold = (id, settled, actualMsat) => withLedgerLock(async () => {
        var reservation = reservations.get(id);
        if (!reservation) throw new LedgerError('NOT_FOUND', `no reservation ${id}`);
        if (!reservation.held) throw new LedgerError('NOT_HELD', `reservation ${id} is still in flight`);

        // Validate BEFORE releasing. Throwing after the delete would free the
        // funds without debiting them - so a bad amount on a payment that DID
        // settle would hand the connection back money it had already spent.
        var spent = actualMsat === undefined ? reservation.netMsat : assertMsat(actualMsat, 'actualMsat');

        reservations.delete(id);
        if (settled) {
            if (reservation.pubkey) await debit(reservation.pubkey, spent);
            // Durable record last, for the same reason as settle: a debit that
            // throws must leave something behind to resolve again.
            await forgetReservation(id);
            log.warn('LEDGER: held reservation resolved as settled', { id, sats: Math.floor(spent / 1000) });
            return { settled: true, spentMsat: spent };
        }
        await forgetReservation(id);
        log.warn('LEDGER: held reservation resolved as not settled', { id });
        return { settled: false, spentMsat: 0 };
    });

    /**
     * Run an outgoing payment under a reservation that cannot leak.
     *
     * `pay` is called with the committed amount in msat, so it can refuse to
     * spend more than was set aside - the reservation is sized from a
     * percentage estimate, and a mint's own fee reserve may exceed it.
     *
     * `pay` must resolve to `{ settled, spentMsat, value }`:
     *   settled === true   → settle(spentMsat)
     *   settled === false  → release   (the mint confirmed nothing moved)
     *   anything else      → hold      (unknown; funds stay committed)
     * If `pay` throws, the reservation is held and the error propagates.
     *
     * @returns {Promise<*>} the `value` field of the pay result
     */
    var withReservation = async (pubkey, netMsat, pay) => {
        var id = await reserve(pubkey, netMsat);
        // Read defensively: nothing should be able to remove a reservation we
        // have only just created, but a TypeError here would leak it.
        var committedMsat = reservations.get(id)?.grossMsat || 0;
        var outcome;
        try {
            outcome = await pay(committedMsat);
        } catch (e) {
            // Never read .message off an unknown throw: if it blew up here the
            // reservation would be orphaned - invisible to held_count and
            // unreachable by resolveHold, which is worse than a hold.
            await hold(id, errorText(e));
            throw e;
        }
        outcome = outcome || {};
        if (outcome.settled === true) await settle(id, outcome.spentMsat || 0);
        else if (outcome.settled === false) await release(id);
        else await hold(id, errorText(outcome.reason) || 'payment outcome not reported');
        return outcome.value;
    };

    // ── Boot recovery ──────────────────────────────────────────────────────

    /**
     * Load reservations left behind by a previous process.
     *
     * Explicitly called at boot, right after the store opens and BEFORE any
     * connection can go live - nothing may reserve against a pool whose earlier
     * commitments have not been read back yet. Kept out of the constructor so
     * that stays synchronous.
     *
     * Everything found is restored HELD. A record only survives if the process
     * died before settle, release or resolve removed it, which means the mint's
     * answer was never seen. Releasing on that evidence would hand back funds
     * that may already have left; holding keeps them committed until an
     * operator checks the mint and calls resolveHold.
     *
     * Idempotent: a second call adds nothing it already has.
     *
     * @returns {Promise<{durable:boolean, restored:number, holds:Array, error?:string}>}
     */
    var restore = () => withLedgerLock(async () => {
        if (!durable) {
            warnNotDurable();
            return { durable: false, restored: 0, holds: [] };
        }

        var rows;
        try {
            rows = await store.listReservations();
        } catch (e) {
            // Do not guess. Reporting zero holds when the answer is unknown is
            // the same silent-free-funds failure this replaced.
            log.error('LEDGER: could not read persisted reservations - committed funds may be unaccounted for', {
                error: errorText(e),
            });
            return { durable: true, restored: 0, holds: [], error: errorText(e) };
        }

        var holds = [];
        for (var row of rows || []) {
            var id = Number(row && row.id);
            if (!Number.isInteger(id) || id <= 0) {
                log.error('LEDGER: skipping a persisted reservation with an unusable id', { id: row && row.id });
                continue;
            }
            if (reservations.has(id)) continue;

            // A corrupt amount must not become "commits nothing". Fall back to
            // the net figure, and say so - a hold for the wrong amount is still
            // an alarm an operator can act on, a hold for zero is not.
            var grossMsat = usableNumber(row.grossMsat);
            var netMsat = usableNumber(row.netMsat);
            if (grossMsat === null) {
                log.error('LEDGER: persisted reservation has an unusable committed amount', {
                    id, grossMsat: row.grossMsat, fallback_msat: netMsat,
                });
                grossMsat = netMsat === null ? 0 : netMsat;
            }
            if (netMsat === null) netMsat = grossMsat;

            var createdAt = usableNumber(row.createdAt);
            var previous = row.held && row.reason ? clipReason(row.reason) : '';
            var reservation = {
                id,
                pubkey: typeof row.pubkey === 'string' && row.pubkey ? row.pubkey : null,
                grossMsat,
                netMsat,
                createdAt: createdAt || Date.now(),
                held: true,
                // Keep what the previous process knew. A hold it had already
                // reasoned about is more useful than "restarted", and losing it
                // would cost the operator the only clue they had.
                reason: clipReason(restartReason(previous)),
            };

            reservations.set(id, reservation);
            // Ids must never collide with a restored one: two reservations
            // under one id would let resolveHold clear the wrong commitment.
            if (id >= nextReservationId) nextReservationId = id + 1;
            // Write back so the durable copy says "held", with the reason, for
            // anyone reading the store directly - and so a second crash before
            // resolution still carries the original reason forward.
            await persistReservation(reservation);

            holds.push({
                id,
                pubkey: reservation.pubkey,
                sats: Math.ceil(grossMsat / 1000),
                reason: reservation.reason,
                age_ms: Math.max(0, Date.now() - reservation.createdAt),
            });
        }

        if (holds.length > 0) {
            log.error('LEDGER: reservations restored from a previous run and held pending resolution', {
                count: holds.length,
                sats: holds.reduce((sum, h) => sum + h.sats, 0),
                holds: holds.slice(0, 20).map(h => ({
                    id: h.id,
                    connection: h.pubkey ? mask(h.pubkey) : 'shared',
                    sats: h.sats,
                })),
            });
        }
        return { durable: true, restored: holds.length, holds };
    });

    // ── Allocation management ──────────────────────────────────────────────

    /** Credit an incoming payment to a dedicated connection. */
    var credit = (pubkey, msat) => withLedgerLock(async () => {
        assertMsat(msat, 'msat');
        var conn = connectionOf(pubkey);
        if (!conn || !conn.dedicated) return 0;
        if (conn.revoked) {
            // The allocation is gone, so there is nothing to credit it to. The
            // ecash is in the pool either way; this line is how the operator
            // finds out it needs reconciling.
            log.warn('LEDGER: incoming payment for a revoked connection stays in the pool', {
                pubkey: mask(pubkey), sats: Math.floor(msat / 1000),
            });
            return 0;
        }
        return writeBalance(pubkey, allocationOf(conn) + msat);
    });

    /** Move sats from the unallocated pool into a connection's allocation. */
    var fund = (pubkey, msat) => withLedgerLock(async () => {
        assertMsat(msat, 'msat');
        if (msat === 0) throw new LedgerError('INVALID_AMOUNT', 'amount must be positive');
        var conn = connectionOf(pubkey);
        if (!conn) throw new LedgerError('NOT_FOUND', 'connection not found');
        if (conn.revoked) throw new LedgerError('REVOKED', 'cannot fund a revoked connection');

        var pool = await poolMsat();
        var available = pool - allocatedMsat() - sharedReservedMsat();
        if (msat > available) throw shortfall('pool', available, msat);

        var next = await writeBalance(pubkey, allocationOf(conn) + msat);
        log.info('LEDGER: funded', { pubkey: mask(pubkey), sats: Math.floor(msat / 1000) });
        return next;
    });

    /** Move sats from a connection's allocation back to the unallocated pool. */
    var withdraw = (pubkey, msat) => withLedgerLock(async () => {
        assertMsat(msat, 'msat');
        if (msat === 0) throw new LedgerError('INVALID_AMOUNT', 'amount must be positive');
        var conn = connectionOf(pubkey);
        if (!conn) throw new LedgerError('NOT_FOUND', 'connection not found');

        // Deliberately allowed on a revoked connection: withdraw is the recovery
        // path, and refusing it could strand funds left by older state.
        // Funds committed to an in-flight payment are not the operator's to take.
        var available = allocationOf(conn) - reservedMsat(pubkey);
        if (msat > available) throw shortfall('allocation', available, msat);

        var next = await writeBalance(pubkey, allocationOf(conn) - msat);
        log.info('LEDGER: withdrawn', { pubkey: mask(pubkey), sats: Math.floor(msat / 1000) });
        return next;
    });

    /**
     * Release a connection's whole allocation on revoke.
     *
     * An in-flight payment is not cancelled - the melt may already be at the
     * mint. Its reservation is re-pointed at the shared pot instead, so the
     * funds stay committed until it resolves, while the connection drops to
     * zero immediately. Both outcomes stay consistent: if the payment settles,
     * the proofs leave the pool and no debit is owed; if it fails, the
     * reservation clears and the funds are simply unallocated again.
     *
     * @returns {Promise<number>} msat actually returned to the pool now
     */
    var releaseAll = pubkey => withLedgerLock(async () => {
        var conn = connectionOf(pubkey);
        if (!conn) return 0;
        var allocated = allocationOf(conn);
        var committed = reservedMsat(pubkey);

        for (var reservation of reservations.values()) {
            if (reservation.pubkey !== pubkey) continue;
            reservation.pubkey = null;
            // Persist the re-pointing too. Without it a crash between here and
            // the payment's outcome would restore a reservation charged to a
            // connection whose allocation is now zero, and settling it would
            // trip the debit alarm for funds that were never its to pay.
            await persistReservation(reservation);
        }
        if (allocated > 0) await writeBalance(pubkey, 0);

        var released = Math.max(0, allocated - committed);
        if (committed > 0) {
            log.warn('LEDGER: revoked with a payment in flight', {
                pubkey: mask(pubkey), in_flight_sats: Math.ceil(committed / 1000),
            });
        }
        return released;
    });

    // ── Reporting ──────────────────────────────────────────────────────────

    /**
     * What this connection may spend, in msat - its own funds minus anything
     * already committed. This is what get_balance reports.
     *
     * The fee reserve is deliberately NOT subtracted: it is a per-payment
     * safety margin, not a reduction of the user's funds. A payment for the
     * full amount can still be refused for that margin, which matches how the
     * balance has always been reported.
     */
    var balanceFor = pubkey => withLedgerLock(async () => {
        var conn = connectionOf(pubkey);
        // Revoked: its allocation went back to the pool, so it holds nothing -
        // and must not be shown the shared pot in its place.
        if (conn && conn.revoked) return 0;
        if (isDedicated(conn)) {
            return Math.max(0, allocationOf(conn) - reservedMsat(pubkey));
        }
        var pool = await poolMsat();
        return Math.max(0, pool - allocatedMsat() - sharedReservedMsat());
    });

    /**
     * What an operator may withdraw from a connection right now - its own
     * allocation less anything committed to a payment in flight.
     *
     * Distinct from balanceFor, which answers "what may this connection spend"
     * and is zero for a revoked connection. Withdrawal is the recovery path, so
     * it must still see funds left on a revoked record by older state.
     */
    var withdrawableFor = pubkey => withLedgerLock(async () => {
        var conn = connectionOf(pubkey);
        if (!conn) return 0;
        return Math.max(0, allocationOf(conn) - reservedMsat(pubkey));
    });

    /** Consistent view of the whole ledger, for the API, CLI, TUI and GUI. */
    var snapshot = () => withLedgerLock(async () => {
        var pool = await poolByMint();
        var allocated = allocatedMsat();
        var reserved = sharedReservedMsat();
        // Per connection, so callers can show an accurate withdrawable figure
        // without taking this lock once per connection.
        var reservedByConnection = {};
        var inFlight = [];
        for (var reservation of reservations.values()) {
            if (reservation.pubkey) {
                reservedByConnection[reservation.pubkey] = (reservedByConnection[reservation.pubkey] || 0) + reservation.grossMsat;
            }
            inFlight.push({
                id: reservation.id,
                pubkey: reservation.pubkey,
                sats: Math.ceil(reservation.grossMsat / 1000),
                held: reservation.held,
                reason: reservation.reason,
                age_ms: Date.now() - reservation.createdAt,
            });
        }
        return {
            pool_msat: pool.msat,
            mints: pool.mints,
            reserved_by_connection: reservedByConnection,
            allocated_msat: allocated,
            reserved_msat: reserved,
            spendable_msat: Math.max(0, pool.msat - allocated - reserved),
            all_reserved_msat: [...reservations.values()].reduce((sum, r) => sum + r.grossMsat, 0),
            in_flight: inFlight,
            held_count: inFlight.filter(r => r.held).length,
        };
    });

    return {
        reserve, settle, release, hold, resolveHold, withReservation,
        credit, fund, withdraw, releaseAll,
        balanceFor, withdrawableFor, snapshot,
        restore,
    };
}
