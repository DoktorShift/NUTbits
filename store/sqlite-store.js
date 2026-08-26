// SqliteStore - SQLite backend with AES-256-GCM encrypted columns
// Atomic proof operations via SQLite transactions (the concurrency fix)

import crypto from 'crypto';
import fs from 'fs';
import { deriveKey, deriveKeyLegacy, encryptValue, decryptValue, decryptState, proofId } from './crypto-utils.js';
import { isPersistableConnection } from './connection-utils.js';
import { createKeyedMutex } from '../lib/mutex.js';

// 1 → 2: `reservations`, the durable record of funds committed to a payment.
var SCHEMA_VERSION = 2;

export class SqliteStore {
    #db;
    #key;       // AES-256 encryption key
    #dbPath;
    #passphrase;
    #stateFile; // .enc file path for migration
    // Only updateTx needs this - every other method here is synchronous
    // better-sqlite3 work and so is already atomic within the process.
    #txLock = createKeyedMutex(); // keyed on app_pubkey + ':' + payment_hash

    constructor({ sqlitePath, passphrase, stateFile }) {
        this.#dbPath = sqlitePath;
        this.#passphrase = passphrase;
        this.#stateFile = stateFile;
    }

    // ── Lifecycle ─────────────────────────────────────────────────────

    async init() {
        if (!this.#passphrase) throw new Error('Passphrase is required');

        var Database = (await import('better-sqlite3')).default;
        this.#db = new Database(this.#dbPath);
        this.#db.pragma('journal_mode = WAL');
        this.#db.pragma('foreign_keys = ON');

        this.#createSchema();
        this.#migrateSchema();
        this.#initEncryptionKey();

        // Migrate from .enc if database is empty and .enc exists
        if (this.#isEmpty() && this.#stateFile && fs.existsSync(this.#stateFile)) {
            this.#migrateFromEncFile();
        }
    }

    async close() {
        if (this.#db) this.#db.close();
    }

    // ── Proofs ────────────────────────────────────────────────────────

    async getProofs(mintUrl) {
        var rows = this.#db.prepare('SELECT proof_enc FROM proofs WHERE mint_url = ?').all(mintUrl);
        return rows.map(r => JSON.parse(decryptValue(this.#key, r.proof_enc)));
    }

    async setProofs(mintUrl, proofs) {
        this.#db.transaction(() => {
            this.#db.prepare('INSERT OR IGNORE INTO mints (url) VALUES (?)').run(mintUrl);
            this.#db.prepare('DELETE FROM proofs WHERE mint_url = ?').run(mintUrl);
            var ins = this.#db.prepare('INSERT INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)');
            for (var p of proofs) {
                ins.run(proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p)));
            }
        })();
    }

    async addProofs(mintUrl, proofs) {
        var ins = this.#db.prepare('INSERT OR IGNORE INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)');
        this.#db.transaction(() => {
            this.#db.prepare('INSERT OR IGNORE INTO mints (url) VALUES (?)').run(mintUrl);
            for (var p of proofs) {
                ins.run(proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p)));
            }
        })();
    }

    async swapProofs(mintUrl, { remove, add }) {
        this.#db.transaction(() => {
            this.#db.prepare('INSERT OR IGNORE INTO mints (url) VALUES (?)').run(mintUrl);
            var del = this.#db.prepare('DELETE FROM proofs WHERE proof_id = ? AND mint_url = ?');
            for (var p of remove) del.run(proofId(p), mintUrl);

            var ins = this.#db.prepare('INSERT OR IGNORE INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)');
            for (var p of add) {
                ins.run(proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p)));
            }
        })();
    }

    // ── Mint Config ───────────────────────────────────────────────────

    async getActiveMintUrl() {
        var row = this.#db.prepare("SELECT value FROM config WHERE key = 'active_mint_url'").get();
        return row?.value || null;
    }

    async setActiveMintUrl(url) {
        this.#db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('active_mint_url', ?)").run(url);
    }

    async getMintInfo(mintUrl) {
        var row = this.#db.prepare('SELECT last_healthy FROM mints WHERE url = ?').get(mintUrl);
        return { lastHealthy: row?.last_healthy || null };
    }

    async setMintInfo(mintUrl, data) {
        if (data.lastHealthy !== undefined) {
            this.#db.prepare('UPDATE mints SET last_healthy = ? WHERE url = ?').run(data.lastHealthy, mintUrl);
        }
    }

    async ensureMint(mintUrl) {
        this.#db.prepare('INSERT OR IGNORE INTO mints (url) VALUES (?)').run(mintUrl);
    }

    // ── NWC Connections ───────────────────────────────────────────────

    async getConnection(appPubkey) {
        var row = this.#db.prepare('SELECT data_enc, user_pubkey, balance FROM connections WHERE app_pubkey = ?').get(appPubkey);
        var txRows = this.#db.prepare('SELECT payment_hash, data_enc FROM transactions WHERE app_pubkey = ?').all(appPubkey);
        if (!row) {
            if (appPubkey !== '__api__' || txRows.length === 0) return null;
            return {
                label: 'API',
                tx_history: Object.fromEntries(txRows.map(tx => [tx.payment_hash, JSON.parse(decryptValue(this.#key, tx.data_enc))])),
                _virtual: true,
            };
        }
        var data = JSON.parse(decryptValue(this.#key, row.data_enc));
        data.balance = row.balance;
        data.tx_history = {};
        for (var tx of txRows) {
            data.tx_history[tx.payment_hash] = JSON.parse(decryptValue(this.#key, tx.data_enc));
        }
        return data;
    }

    async getAllConnections() {
        var rows = this.#db.prepare('SELECT app_pubkey FROM connections').all();
        var result = {};
        for (var row of rows) {
            result[row.app_pubkey] = await this.getConnection(row.app_pubkey);
        }
        var apiConn = await this.getConnection('__api__');
        if (apiConn) result.__api__ = apiConn;
        return result;
    }

    async setConnection(appPubkey, info) {
        if (!isPersistableConnection(appPubkey, info)) return;
        var { tx_history, balance, user_pubkey, ...rest } = info;
        this.#db.prepare(
            'INSERT OR REPLACE INTO connections (app_pubkey, data_enc, user_pubkey, balance) VALUES (?, ?, ?, ?)'
        ).run(appPubkey, encryptValue(this.#key, JSON.stringify({ ...rest, user_pubkey })), user_pubkey || '', balance || 0);

        // Persist tx_history
        if (tx_history) {
            for (var [pmthash, tx] of Object.entries(tx_history)) {
                await this.setTx(appPubkey, pmthash, tx);
            }
        }
    }

    async updateConnection(appPubkey, fields) {
        if (fields.balance !== undefined) {
            this.#db.prepare('UPDATE connections SET balance = ? WHERE app_pubkey = ?').run(fields.balance, appPubkey);
        }
        // For other fields, re-encrypt the data blob
        var keysNeedingReEncrypt = Object.keys(fields).filter(k => k !== 'balance' && k !== 'tx_history');
        if (keysNeedingReEncrypt.length > 0) {
            var row = this.#db.prepare('SELECT data_enc FROM connections WHERE app_pubkey = ?').get(appPubkey);
            if (row) {
                var data = JSON.parse(decryptValue(this.#key, row.data_enc));
                Object.assign(data, fields);
                delete data.balance;
                delete data.tx_history;
                this.#db.prepare('UPDATE connections SET data_enc = ? WHERE app_pubkey = ?')
                    .run(encryptValue(this.#key, JSON.stringify(data)), appPubkey);
            }
        }
    }

    // ── Transactions ──────────────────────────────────────────────────

    async getTx(appPubkey, pmthash) {
        var row = this.#db.prepare('SELECT data_enc FROM transactions WHERE payment_hash = ? AND app_pubkey = ?').get(pmthash, appPubkey);
        return row ? JSON.parse(decryptValue(this.#key, row.data_enc)) : null;
    }

    async setTx(appPubkey, pmthash, tx) {
        this.#db.prepare(
            `INSERT OR REPLACE INTO transactions (payment_hash, app_pubkey, type, amount, paid, created_at, settled_at, data_enc)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(pmthash, appPubkey, tx.type, tx.amount, tx.paid ? 1 : 0, tx.created_at, tx.settled_at, encryptValue(this.#key, JSON.stringify(tx)));
    }

    async updateTx(appPubkey, pmthash, fields) {
        // The two awaits yield to the microtask queue between the read and the
        // write, so this is the one method here that is NOT atomic: concurrent
        // updates to one tx interleave and the second clobbers the first.
        return this.#txLock(appPubkey + ':' + pmthash, async () => {
            var tx = await this.getTx(appPubkey, pmthash);
            if (!tx) return;
            Object.assign(tx, fields);
            await this.setTx(appPubkey, pmthash, tx);
        });
    }

    async listTxs(appPubkey, filters = {}) {
        var conditions = ['app_pubkey = ?'];
        var params = [appPubkey];

        if (!filters.unpaid) { conditions.push('paid = 1'); }
        if (filters.type) { conditions.push('type = ?'); params.push(filters.type); }
        if (filters.from) { conditions.push('created_at >= ?'); params.push(filters.from); }
        if (filters.until) { conditions.push('created_at <= ?'); params.push(filters.until); }

        var sql = `SELECT data_enc FROM transactions WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`;
        if (filters.limit) { sql += ' LIMIT ?'; params.push(Number(filters.limit)); }
        if (filters.offset) { sql += ' OFFSET ?'; params.push(Number(filters.offset)); }

        var rows = this.#db.prepare(sql).all(...params);
        return rows.map(r => JSON.parse(decryptValue(this.#key, r.data_enc)));
    }

    // ── Counters (NUT-13) ───────────────────────────────────────────
    //
    // reserveCounter is the ONLY correct way to consume counters: a
    // getCounter + setCounter pair is a read-modify-write, and the await
    // between the two lets a second reservation read the same cursor and
    // derive the same blinded messages. getCounter/setCounter below are for
    // reading and for migrations, not for advancing a live cursor.

    async getCounter(keysetId) {
        var row = this.#db.prepare('SELECT next_counter FROM counters WHERE keyset_id = ?').get(keysetId);
        return row?.next_counter || null;
    }

    async setCounter(keysetId, next) {
        this.#db.prepare('INSERT OR REPLACE INTO counters (keyset_id, next_counter) VALUES (?, ?)').run(keysetId, next);
    }

    // Reserve n counters and return the value the cursor had before. n is a
    // non-negative safe integer; n === 0 must not mutate anything (that is
    // cashu-ts peeking at the cursor). One statement, so the increment and the
    // read of what it replaced cannot be split by anything - not another
    // reservation here, and not another writer on the same database file.
    async reserveCounter(keysetId, n) {
        if (!n) return this.#db.prepare('SELECT next_counter FROM counters WHERE keyset_id = ?').get(keysetId)?.next_counter || 0;
        var row = this.#db.prepare(
            `INSERT INTO counters (keyset_id, next_counter) VALUES (?, ?)
             ON CONFLICT(keyset_id) DO UPDATE SET next_counter = next_counter + ?
             RETURNING next_counter`
        ).get(keysetId, n, n);
        return row.next_counter - n;
    }

    // Monotonic bump. Returns the resulting cursor, which is never lower than
    // the one it started at.
    async advanceCounter(keysetId, minNext) {
        var row = this.#db.prepare(
            `INSERT INTO counters (keyset_id, next_counter) VALUES (?, ?)
             ON CONFLICT(keyset_id) DO UPDATE SET next_counter = MAX(next_counter, ?)
             RETURNING next_counter`
        ).get(keysetId, minNext, minNext);
        return row.next_counter;
    }

    // ── Daily Spend Tracking ─────────────────────────────────────────

    async getDailySpend(appPubkey, date) {
        var key = `${appPubkey}:${date}`;
        var row = this.#db.prepare('SELECT sats FROM daily_spend WHERE spend_key = ?').get(key);
        return row?.sats || 0;
    }

    async addDailySpend(appPubkey, date, amountSats) {
        var key = `${appPubkey}:${date}`;
        this.#db.prepare('INSERT INTO daily_spend (spend_key, sats) VALUES (?, ?) ON CONFLICT(spend_key) DO UPDATE SET sats = sats + ?').run(key, amountSats, amountSats);
        // Clean up old dates
        this.#db.prepare("DELETE FROM daily_spend WHERE spend_key NOT LIKE ?").run(`%:${date}`);
    }

    // ── Payment Reservations ─────────────────────────────────────────
    // Funds committed to an outgoing payment, owned by ledger.js. Open
    // reservations only: settle, release and resolve delete their record.
    // Whatever is still here at boot is a payment whose outcome was never
    // learned, and comes back HELD.
    //
    // Stored in the clear, like `balance`, `daily_spend` and `counters`: a
    // reservation is an id, a public connection key, two amounts, a timestamp
    // and an operator-facing reason - the same reason string /api/v1/ledger
    // already returns. Encrypting it would buy nothing and would make the one
    // record that MUST survive a crash depend on a decrypt succeeding.

    async listReservations() {
        var rows = this.#db.prepare(
            'SELECT id, app_pubkey, gross_msat, net_msat, created_at, held, reason FROM reservations ORDER BY id'
        ).all();
        return rows.map(r => ({
            id: Number(r.id),
            pubkey: r.app_pubkey || null,
            grossMsat: Number(r.gross_msat),
            netMsat: Number(r.net_msat),
            createdAt: Number(r.created_at) || 0,
            held: !!r.held,
            reason: r.reason || null,
        }));
    }

    async setReservation(id, reservation) {
        this.#db.prepare(
            `INSERT OR REPLACE INTO reservations (id, app_pubkey, gross_msat, net_msat, created_at, held, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
            Number(id),
            reservation.pubkey || null,
            Number(reservation.grossMsat) || 0,
            Number(reservation.netMsat) || 0,
            Number(reservation.createdAt) || 0,
            reservation.held ? 1 : 0,
            reservation.reason || null
        );
    }

    async deleteReservation(id) {
        this.#db.prepare('DELETE FROM reservations WHERE id = ?').run(Number(id));
    }

    // ── Bulk ──────────────────────────────────────────────────────────

    async saveAll() {
        // No-op - SQLite persists immediately
    }

    // ── Internal ──────────────────────────────────────────────────────

    #createSchema() {
        this.#db.exec(`
            CREATE TABLE IF NOT EXISTS config (
                key TEXT PRIMARY KEY,
                value TEXT
            );
            CREATE TABLE IF NOT EXISTS mints (
                url TEXT PRIMARY KEY,
                last_healthy INTEGER,
                is_active INTEGER DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS proofs (
                proof_id TEXT PRIMARY KEY,
                mint_url TEXT NOT NULL,
                amount INTEGER NOT NULL,
                proof_enc BLOB NOT NULL,
                FOREIGN KEY (mint_url) REFERENCES mints(url)
            );
            CREATE INDEX IF NOT EXISTS idx_proofs_mint ON proofs(mint_url);
            CREATE TABLE IF NOT EXISTS connections (
                app_pubkey TEXT PRIMARY KEY,
                data_enc BLOB NOT NULL,
                user_pubkey TEXT NOT NULL DEFAULT '',
                balance INTEGER DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS transactions (
                payment_hash TEXT NOT NULL,
                app_pubkey TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT '',
                amount INTEGER NOT NULL DEFAULT 0,
                paid INTEGER DEFAULT 0,
                created_at INTEGER,
                settled_at INTEGER,
                data_enc BLOB NOT NULL,
                PRIMARY KEY (payment_hash, app_pubkey)
            );
            CREATE INDEX IF NOT EXISTS idx_tx_app ON transactions(app_pubkey, created_at DESC);
            CREATE TABLE IF NOT EXISTS counters (
                keyset_id TEXT PRIMARY KEY,
                next_counter INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS daily_spend (
                spend_key TEXT PRIMARY KEY,
                sats INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS reservations (
                id INTEGER PRIMARY KEY,
                app_pubkey TEXT,
                gross_msat INTEGER NOT NULL DEFAULT 0,
                net_msat INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER,
                held INTEGER NOT NULL DEFAULT 0,
                reason TEXT
            );
        `);
        this.#db.prepare("INSERT OR IGNORE INTO config (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    }

    // Every statement above is idempotent and runs on every open, so an
    // existing database gains new tables and indexes just by starting up. What
    // it does NOT gain is a corrected version marker: `INSERT OR IGNORE` leaves
    // the old row alone. This moves it, the same way #migrateScryptParams moves
    // `scrypt_version` - one transaction, marker written with the work, so a
    // crash half way leaves the database on the version it actually has.
    #migrateSchema() {
        var row = this.#db.prepare("SELECT value FROM config WHERE key = 'schema_version'").get();
        var current = row ? Number(row.value) : 0;
        if (!Number.isInteger(current) || current < 0) current = 0;
        if (current >= SCHEMA_VERSION) return;

        this.#db.transaction(() => {
            // v1 → v2 adds `reservations`, which #createSchema has already
            // created. There is no data to move: a process that predates this
            // held its reservations in memory, so an upgrading wallet has
            // nothing committed to recover. The step exists so the marker is
            // accurate for the migrations that come after it.
            this.#db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
        })();
    }

    #initEncryptionKey() {
        var row = this.#db.prepare("SELECT value FROM config WHERE key = 'encryption_salt'").get();
        var salt;
        if (row) {
            salt = Buffer.from(row.value, 'hex');
        } else {
            salt = crypto.randomBytes(16);
            this.#db.prepare("INSERT INTO config (key, value) VALUES ('encryption_salt', ?)").run(salt.toString('hex'));
        }

        // Check if DB was created with legacy scrypt params
        var versionRow = this.#db.prepare("SELECT value FROM config WHERE key = 'scrypt_version'").get();
        if (versionRow && versionRow.value === '2') {
            this.#key = deriveKey(this.#passphrase, salt);
        } else if (!row) {
            // Fresh DB - use strong params from the start
            this.#key = deriveKey(this.#passphrase, salt);
            this.#db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('scrypt_version', '2')").run();
        } else {
            // Existing DB with legacy params - migrate all encrypted data
            var legacyKey = deriveKeyLegacy(this.#passphrase, salt);
            var newKey = deriveKey(this.#passphrase, salt);
            this.#migrateScryptParams(legacyKey, newKey);
            this.#key = newKey;
        }
    }

    #migrateScryptParams(oldKey, newKey) {
        this.#db.transaction(() => {
            var proofs = this.#db.prepare('SELECT proof_id, proof_enc FROM proofs').all();
            var updateProof = this.#db.prepare('UPDATE proofs SET proof_enc = ? WHERE proof_id = ?');
            for (var p of proofs) {
                updateProof.run(encryptValue(newKey, decryptValue(oldKey, p.proof_enc)), p.proof_id);
            }

            var conns = this.#db.prepare('SELECT app_pubkey, data_enc FROM connections').all();
            var updateConn = this.#db.prepare('UPDATE connections SET data_enc = ? WHERE app_pubkey = ?');
            for (var c of conns) {
                updateConn.run(encryptValue(newKey, decryptValue(oldKey, c.data_enc)), c.app_pubkey);
            }

            var txs = this.#db.prepare('SELECT payment_hash, app_pubkey, data_enc FROM transactions').all();
            var updateTx = this.#db.prepare('UPDATE transactions SET data_enc = ? WHERE payment_hash = ? AND app_pubkey = ?');
            for (var t of txs) {
                updateTx.run(encryptValue(newKey, decryptValue(oldKey, t.data_enc)), t.payment_hash, t.app_pubkey);
            }

            // Version marker inside transaction - atomic with re-encryption
            this.#db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('scrypt_version', '2')").run();
        })();
    }

    #isEmpty() {
        var row = this.#db.prepare('SELECT COUNT(*) as count FROM connections').get();
        var row2 = this.#db.prepare('SELECT COUNT(*) as count FROM proofs').get();
        return row.count === 0 && row2.count === 0;
    }

    #migrateFromEncFile() {
        try {
            var blob = fs.readFileSync(this.#stateFile);
            var plaintext = decryptState(this.#passphrase, blob);
            var restored = JSON.parse(plaintext);

            this.#db.transaction(() => {
                // Migrate mints + proofs
                var mints = restored.mints || {};
                var flatProofs = restored.proofs || restored.utxos || [];
                var activeMint = restored.activeMintUrl;

                // Handle old flat proofs
                if (flatProofs.length > 0 && !Object.values(mints).some(m => m.proofs?.length > 0) && activeMint) {
                    mints[activeMint] = { proofs: flatProofs, lastHealthy: null };
                }

                for (var [mintUrl, mintData] of Object.entries(mints)) {
                    this.#db.prepare('INSERT OR IGNORE INTO mints (url, last_healthy) VALUES (?, ?)').run(mintUrl, mintData.lastHealthy || null);
                    var ins = this.#db.prepare('INSERT OR IGNORE INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)');
                    for (var p of (mintData.proofs || [])) {
                        ins.run(proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p)));
                    }
                }

                if (activeMint) {
                    this.#db.prepare("INSERT OR REPLACE INTO config (key, value) VALUES ('active_mint_url', ?)").run(activeMint);
                }

                // Migrate NWC connections
            var nwcInfo = restored.nostr_state?.nwc_info || {};
            for (var [appPk, info] of Object.entries(nwcInfo)) {
                if (!isPersistableConnection(appPk, info)) continue;
                var { tx_history, balance, user_pubkey, ...rest } = info;
                this.#db.prepare(
                    'INSERT OR REPLACE INTO connections (app_pubkey, data_enc, user_pubkey, balance) VALUES (?, ?, ?, ?)'
                    ).run(appPk, encryptValue(this.#key, JSON.stringify({ ...rest, user_pubkey })), user_pubkey || '', balance || 0);

                    if (tx_history) {
                        var txIns = this.#db.prepare(
                            `INSERT OR REPLACE INTO transactions (payment_hash, app_pubkey, type, amount, paid, created_at, settled_at, data_enc)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
                        );
                        for (var [pmthash, tx] of Object.entries(tx_history)) {
                            txIns.run(pmthash, appPk, tx.type || '', tx.amount || 0, tx.paid ? 1 : 0, tx.created_at, tx.settled_at, encryptValue(this.#key, JSON.stringify(tx)));
                        }
                    }
                }

                // Counters and daily spend. Dropping the counters is the
                // dangerous one: NUT-13 derives every blinded message from the
                // seed plus a per-keyset cursor, so a cursor reset to 0
                // re-derives secrets that are already spent - the mint refuses
                // them as issued, and that ecash is gone. Switching backends
                // must not do that.
                for (var [keysetId, nextCounter] of Object.entries(restored.counters || {})) {
                    this.#db.prepare('INSERT OR REPLACE INTO counters (keyset_id, next_counter) VALUES (?, ?)')
                        .run(keysetId, nextCounter);
                }
                for (var [spendKey, spentSats] of Object.entries(restored.dailySpend || {})) {
                    this.#db.prepare('INSERT OR REPLACE INTO daily_spend (spend_key, sats) VALUES (?, ?)')
                        .run(spendKey, spentSats);
                }

                // Open reservations. A wallet that switches backends mid-flight
                // must not lose its committed funds on the way across - that is
                // the same silent forgetting persistence exists to prevent.
                var resIns = this.#db.prepare(
                    `INSERT OR REPLACE INTO reservations (id, app_pubkey, gross_msat, net_msat, created_at, held, reason)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`
                );
                for (var res of Object.values(restored.reservations || {})) {
                    if (!Number.isInteger(Number(res?.id))) continue;
                    resIns.run(
                        Number(res.id), res.pubkey || null,
                        Number(res.grossMsat) || 0, Number(res.netMsat) || 0,
                        Number(res.createdAt) || 0, res.held ? 1 : 0, res.reason || null
                    );
                }
            })();

            // Rename old .enc file as backup
            fs.renameSync(this.#stateFile, this.#stateFile + '.migrated');
            console.log(`[MIGRATION] Migrated .enc state to SQLite. Old file renamed to ${this.#stateFile}.migrated`);
        } catch (e) {
            console.error('[MIGRATION] Failed to migrate from .enc file:', e.message);
        }
    }
}
