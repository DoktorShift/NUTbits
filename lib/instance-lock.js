// ── Single-Instance Lock ───────────────────────────────────────────────────
//
// Two NUTbits processes sharing one state backend double-spend. Proof
// selection is serialized by an in-process mutex, and so is the allocation
// ledger, so neither process sees the other's in-flight work: both read the
// same proofs, both melt them, and one payment fails while its proofs are
// restored as if unspent. Nothing used to prevent this - the API server
// unlinks a stale socket before binding, so a second instance quietly takes
// over the socket and both keep running.
//
// SCOPE: this is a same-host guard, built on a PID file. It does not cover two
// machines sharing one MySQL database; that needs a lock held in the database
// itself. Until that exists the MySQL backend is single-instance too - see
// docs/DATABASE.md.

import fs from 'fs';

/**
 * @param {string} lockFile  path to hold the lock at, e.g. `<stateFile>.lock`
 * @param {object} [deps]    injectable for tests: { fs, pid, isAlive }
 */
export function createInstanceLock(lockFile, deps = {}) {
    var io = deps.fs || fs;
    var ownPid = deps.pid || process.pid;

    // Signal 0 tests for a process without delivering anything. ESRCH means it
    // is gone; EPERM means it exists but belongs to another user, which still
    // counts as running.
    var isAlive = deps.isAlive || (pid => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (e) {
            return e.code !== 'ESRCH';
        }
    });

    /**
     * @returns {{ok: true} | {ok: false, heldBy?: number, error?: string}}
     */
    var acquire = () => {
        // Two passes at most: one to try, one to retry after clearing a stale
        // lock. A third would mean another starter is racing us, and losing
        // that race is the correct outcome.
        for (var attempt = 0; attempt < 2; attempt++) {
            try {
                // 'wx' fails when the file exists, which makes creation atomic.
                io.writeFileSync(lockFile, JSON.stringify({ pid: ownPid, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });
                return { ok: true };
            } catch (e) {
                if (e.code !== 'EEXIST') return { ok: false, error: e.message };
            }

            var holder = null;
            try { holder = JSON.parse(io.readFileSync(lockFile, 'utf8')); } catch (e) { /* unreadable counts as stale */ }

            if (holder && Number.isInteger(holder.pid)) {
                if (holder.pid === ownPid) return { ok: true };   // already ours
                if (isAlive(holder.pid)) return { ok: false, heldBy: holder.pid };
            }

            // The holder is gone. Clear the stale lock and try once more.
            try { io.unlinkSync(lockFile); } catch (e) { /* raced another starter */ }
        }

        return { ok: false, error: 'could not acquire instance lock' };
    };

    // Only ever removes our own lock, so a shutdown racing a successor's
    // startup cannot delete the lock that successor now holds.
    var release = () => {
        try {
            var holder = JSON.parse(io.readFileSync(lockFile, 'utf8'));
            if (holder.pid === ownPid) io.unlinkSync(lockFile);
        } catch (e) { /* never block shutdown on this */ }
    };

    return { acquire, release, path: lockFile };
}

/** Lock beside the data the backend actually uses, not always the .enc file. */
export function lockPathFor(config) {
    var target = config.stateBackend === 'sqlite'
        ? (config.sqlitePath || String(config.stateFile).replace(/\.enc$/, '.db'))
        : config.stateFile;
    return target + '.lock';
}
