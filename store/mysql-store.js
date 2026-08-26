// MysqlStore - MySQL backend with AES-256-GCM encrypted columns
// Uses mysql2/promise for async operations with connection pooling

import crypto from 'crypto';
import fs from 'fs';
import { deriveKey, deriveKeyLegacy, encryptValue, decryptValue, decryptState, proofId } from './crypto-utils.js';
import { isPersistableConnection } from './connection-utils.js';
import { createKeyedMutex } from '../lib/mutex.js';

// 1 → 2: `reservations`, the durable record of funds committed to a payment.
var SCHEMA_VERSION = 2;

export class MysqlStore {
    #pool;
    #key;       // AES-256 encryption key
    #mysqlUrl;
    #passphrase;
    #stateFile; // .enc file path for migration
    // Per-record locks for the two read-modify-write paths below. Per instance,
    // so two stores never share a lock; per key, so unrelated records never wait.
    #connLock = createKeyedMutex(); // keyed on app_pubkey
    #txLock = createKeyedMutex();   // keyed on app_pubkey + ':' + payment_hash

    constructor({ mysqlUrl, passphrase, stateFile }) {
        this.#mysqlUrl = mysqlUrl;
        this.#passphrase = passphrase;
        this.#stateFile = stateFile;
    }

    // ── Lifecycle ─────────────────────────────────────────────────────

    async init() {
        if (!this.#passphrase) throw new Error('Passphrase is required');
        if (!this.#mysqlUrl) throw new Error('NUTBITS_MYSQL_URL is required for mysql backend');

        var mysql = await import('mysql2/promise');
        this.#pool = mysql.createPool(this.#mysqlUrl);

        await this.#createSchema();
        await this.#migrateSchema();
        await this.#initEncryptionKey();

        // Migrate from .enc if database is empty and .enc exists
        if (await this.#isEmpty() && this.#stateFile && fs.existsSync(this.#stateFile)) {
            await this.#migrateFromEncFile();
        }
    }

    async close() {
        if (this.#pool) await this.#pool.end();
    }

    // ── Proofs ────────────────────────────────────────────────────────

    async getProofs(mintUrl) {
        var [rows] = await this.#pool.execute('SELECT proof_enc FROM proofs WHERE mint_url = ?', [mintUrl]);
        return rows.map(r => JSON.parse(decryptValue(this.#key, r.proof_enc)));
    }

    async setProofs(mintUrl, proofs) {
        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.execute('INSERT IGNORE INTO mints (url) VALUES (?)', [mintUrl]);
            await conn.execute('DELETE FROM proofs WHERE mint_url = ?', [mintUrl]);
            for (var p of proofs) {
                await conn.execute('INSERT INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)',
                    [proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p))]);
            }

            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    async addProofs(mintUrl, proofs) {
        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.execute('INSERT IGNORE INTO mints (url) VALUES (?)', [mintUrl]);
            for (var p of proofs) {
                await conn.execute(
                    'INSERT IGNORE INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)',
                    [proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p))]
                );
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    async swapProofs(mintUrl, { remove, add }) {
        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.execute('INSERT IGNORE INTO mints (url) VALUES (?)', [mintUrl]);
            for (var p of remove) {
                await conn.execute('DELETE FROM proofs WHERE proof_id = ? AND mint_url = ?', [proofId(p), mintUrl]);
            }
            for (var p of add) {
                await conn.execute(
                    'INSERT IGNORE INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)',
                    [proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p))]
                );
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    // ── Mint Config ───────────────────────────────────────────────────

    async getActiveMintUrl() {
        var [rows] = await this.#pool.execute("SELECT v FROM config WHERE k = 'active_mint_url'");
        return rows[0]?.v || null;
    }

    async setActiveMintUrl(url) {
        await this.#pool.execute("INSERT INTO config (k, v) VALUES ('active_mint_url', ?) ON DUPLICATE KEY UPDATE v = ?", [url, url]);
    }

    async getMintInfo(mintUrl) {
        var [rows] = await this.#pool.execute('SELECT last_healthy FROM mints WHERE url = ?', [mintUrl]);
        return { lastHealthy: rows[0]?.last_healthy || null };
    }

    async setMintInfo(mintUrl, data) {
        if (data.lastHealthy !== undefined) {
            await this.#pool.execute('UPDATE mints SET last_healthy = ? WHERE url = ?', [data.lastHealthy, mintUrl]);
        }
    }

    async ensureMint(mintUrl) {
        await this.#pool.execute('INSERT IGNORE INTO mints (url) VALUES (?)', [mintUrl]);
    }

    // ── NWC Connections ───────────────────────────────────────────────

    async getConnection(appPubkey) {
        var [rows] = await this.#pool.execute('SELECT data_enc, user_pubkey, balance FROM connections WHERE app_pubkey = ?', [appPubkey]);
        var [txRows] = await this.#pool.execute('SELECT payment_hash, data_enc FROM transactions WHERE app_pubkey = ?', [appPubkey]);
        if (!rows[0]) {
            if (appPubkey !== '__api__' || txRows.length === 0) return null;
            return {
                label: 'API',
                tx_history: Object.fromEntries(txRows.map(tx => [tx.payment_hash, JSON.parse(decryptValue(this.#key, tx.data_enc))])),
                _virtual: true,
            };
        }
        var data = JSON.parse(decryptValue(this.#key, rows[0].data_enc));
        data.balance = rows[0].balance;
        data.tx_history = {};
        for (var tx of txRows) {
            data.tx_history[tx.payment_hash] = JSON.parse(decryptValue(this.#key, tx.data_enc));
        }
        return data;
    }

    async getAllConnections() {
        var [rows] = await this.#pool.execute('SELECT app_pubkey FROM connections');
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
        await this.#pool.execute(
            'INSERT INTO connections (app_pubkey, data_enc, user_pubkey, balance) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE data_enc = VALUES(data_enc), user_pubkey = VALUES(user_pubkey), balance = VALUES(balance)',
            [appPubkey, encryptValue(this.#key, JSON.stringify({ ...rest, user_pubkey })), user_pubkey || '', balance || 0]
        );
        if (tx_history) {
            for (var [pmthash, tx] of Object.entries(tx_history)) {
                await this.setTx(appPubkey, pmthash, tx);
            }
        }
    }

    async updateConnection(appPubkey, fields) {
        // Lost update: the blob is read, merged and written back with real
        // network I/O between SELECT and UPDATE, so two concurrent calls with
        // different fields both write a blob built from the pre-update read and
        // the first writer's field is silently dropped. Serialize per pubkey.
        return this.#connLock(appPubkey, async () => {
            if (fields.balance !== undefined) {
                await this.#pool.execute('UPDATE connections SET balance = ? WHERE app_pubkey = ?', [fields.balance, appPubkey]);
            }
            var keysNeedingReEncrypt = Object.keys(fields).filter(k => k !== 'balance' && k !== 'tx_history');
            if (keysNeedingReEncrypt.length > 0) {
                var [rows] = await this.#pool.execute('SELECT data_enc FROM connections WHERE app_pubkey = ?', [appPubkey]);
                if (rows[0]) {
                    var data = JSON.parse(decryptValue(this.#key, rows[0].data_enc));
                    Object.assign(data, fields);
                    delete data.balance;
                    delete data.tx_history;
                    await this.#pool.execute('UPDATE connections SET data_enc = ? WHERE app_pubkey = ?',
                        [encryptValue(this.#key, JSON.stringify(data)), appPubkey]);
                }
            }
        });
    }

    // ── Transactions ──────────────────────────────────────────────────

    async getTx(appPubkey, pmthash) {
        var [rows] = await this.#pool.execute('SELECT data_enc FROM transactions WHERE payment_hash = ? AND app_pubkey = ?', [pmthash, appPubkey]);
        return rows[0] ? JSON.parse(decryptValue(this.#key, rows[0].data_enc)) : null;
    }

    async setTx(appPubkey, pmthash, tx) {
        await this.#pool.execute(
            `INSERT INTO transactions (payment_hash, app_pubkey, type, amount, paid, created_at, settled_at, data_enc)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE type = VALUES(type), amount = VALUES(amount), paid = VALUES(paid),
             created_at = VALUES(created_at), settled_at = VALUES(settled_at), data_enc = VALUES(data_enc)`,
            [pmthash, appPubkey, tx.type || '', tx.amount || 0, tx.paid ? 1 : 0, tx.created_at, tx.settled_at, encryptValue(this.#key, JSON.stringify(tx))]
        );
    }

    async updateTx(appPubkey, pmthash, fields) {
        // Same read-modify-write shape as updateConnection: getTx and setTx are
        // separate round trips, so concurrent updates to one tx clobber each
        // other. Serialize per transaction.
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

        var [rows] = await this.#pool.query(sql, params);
        return rows.map(r => JSON.parse(decryptValue(this.#key, r.data_enc)));
    }

    // ── Counters (NUT-13) ───────────────────────────────────────────
    //
    // reserveCounter is the ONLY correct way to consume counters: a
    // getCounter + setCounter pair is a read-modify-write, and the await
    // between the two lets a second reservation read the same cursor and
    // derive the same blinded messages. getCounter/setCounter below are for
    // reading and for migrations, not for advancing a live cursor.
    //
    // MySQL is the one backend where the caller may not be the only writer:
    // the single-instance guard is a same-host PID file, so two machines can
    // share this database. That is why the reservation is done in the
    // database, in a transaction, rather than trusting an in-process lock.

    async getCounter(keysetId) {
        var [rows] = await this.#pool.execute('SELECT next_counter FROM counters WHERE keyset_id = ?', [keysetId]);
        return rows[0] ? Number(rows[0].next_counter) : null;
    }

    async setCounter(keysetId, next) {
        await this.#pool.execute(
            'INSERT INTO counters (keyset_id, next_counter) VALUES (?, ?) ON DUPLICATE KEY UPDATE next_counter = ?',
            [keysetId, next, next]
        );
    }

    // Reserve n counters and return the value the cursor had before. n is a
    // non-negative safe integer; n === 0 must not mutate anything (that is
    // cashu-ts peeking at the cursor).
    //
    // The upsert takes an exclusive lock on the row and holds it until COMMIT,
    // so the SELECT that follows it on the SAME connection reads our own
    // increment and nobody else's - `next_counter - n` is exactly the cursor
    // we replaced. Splitting these across pooled connections, or reading
    // outside the transaction, would reintroduce the race.
    async reserveCounter(keysetId, n) {
        if (!n) return (await this.getCounter(keysetId)) || 0;
        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.execute(
                'INSERT INTO counters (keyset_id, next_counter) VALUES (?, ?) ON DUPLICATE KEY UPDATE next_counter = next_counter + ?',
                [keysetId, n, n]
            );
            var [rows] = await conn.execute('SELECT next_counter FROM counters WHERE keyset_id = ?', [keysetId]);
            await conn.commit();
            return Number(rows[0].next_counter) - n;
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    // Monotonic bump. Returns the resulting cursor, which is never lower than
    // the one it started at. GREATEST does the comparison inside the database,
    // so a concurrent bump can only ever push it further forward.
    async advanceCounter(keysetId, minNext) {
        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.execute(
                'INSERT INTO counters (keyset_id, next_counter) VALUES (?, ?) ON DUPLICATE KEY UPDATE next_counter = GREATEST(next_counter, ?)',
                [keysetId, minNext, minNext]
            );
            var [rows] = await conn.execute('SELECT next_counter FROM counters WHERE keyset_id = ?', [keysetId]);
            await conn.commit();
            return Number(rows[0].next_counter);
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    // ── Daily Spend Tracking ─────────────────────────────────────────

    async getDailySpend(appPubkey, date) {
        var key = `${appPubkey}:${date}`;
        var [rows] = await this.#pool.execute('SELECT sats FROM daily_spend WHERE spend_key = ?', [key]);
        return rows[0] ? Number(rows[0].sats) : 0;
    }

    async addDailySpend(appPubkey, date, amountSats) {
        var key = `${appPubkey}:${date}`;
        await this.#pool.execute(
            'INSERT INTO daily_spend (spend_key, sats) VALUES (?, ?) ON DUPLICATE KEY UPDATE sats = sats + ?',
            [key, amountSats, amountSats]
        );
        // Clean up old dates
        await this.#pool.execute("DELETE FROM daily_spend WHERE spend_key NOT LIKE ?", [`%:${date}`]);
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
        var [rows] = await this.#pool.execute(
            'SELECT id, app_pubkey, gross_msat, net_msat, created_at, held, reason FROM reservations ORDER BY id'
        );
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
        await this.#pool.execute(
            `INSERT INTO reservations (id, app_pubkey, gross_msat, net_msat, created_at, held, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE app_pubkey = VALUES(app_pubkey), gross_msat = VALUES(gross_msat),
             net_msat = VALUES(net_msat), created_at = VALUES(created_at), held = VALUES(held), reason = VALUES(reason)`,
            [
                Number(id),
                reservation.pubkey || null,
                Number(reservation.grossMsat) || 0,
                Number(reservation.netMsat) || 0,
                Number(reservation.createdAt) || 0,
                reservation.held ? 1 : 0,
                reservation.reason || null,
            ]
        );
    }

    async deleteReservation(id) {
        await this.#pool.execute('DELETE FROM reservations WHERE id = ?', [Number(id)]);
    }

    // ── Bulk ──────────────────────────────────────────────────────────

    async saveAll() {
        // No-op - MySQL persists immediately
    }

    // ── Internal ──────────────────────────────────────────────────────

    async #createSchema() {
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS config (
                k VARCHAR(128) PRIMARY KEY,
                v TEXT
            )
        `);
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS mints (
                url VARCHAR(512) PRIMARY KEY,
                last_healthy BIGINT,
                is_active TINYINT DEFAULT 0
            )
        `);
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS proofs (
                proof_id VARCHAR(64) PRIMARY KEY,
                mint_url VARCHAR(512) NOT NULL,
                amount INT NOT NULL,
                proof_enc BLOB NOT NULL
            )
        `);
        // Index (ignore error if exists)
        await this.#pool.execute('CREATE INDEX idx_proofs_mint ON proofs(mint_url)').catch(() => {});
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS connections (
                app_pubkey VARCHAR(128) PRIMARY KEY,
                data_enc BLOB NOT NULL,
                user_pubkey VARCHAR(128) NOT NULL DEFAULT '',
                balance BIGINT DEFAULT 0
            )
        `);
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS transactions (
                payment_hash VARCHAR(128) NOT NULL,
                app_pubkey VARCHAR(128) NOT NULL,
                type VARCHAR(16) NOT NULL DEFAULT '',
                amount BIGINT NOT NULL DEFAULT 0,
                paid TINYINT DEFAULT 0,
                created_at BIGINT,
                settled_at BIGINT,
                data_enc BLOB NOT NULL,
                PRIMARY KEY (payment_hash, app_pubkey)
            )
        `);
        await this.#pool.execute('CREATE INDEX idx_tx_app ON transactions(app_pubkey, created_at DESC)').catch(() => {});
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS counters (
                keyset_id VARCHAR(128) PRIMARY KEY,
                next_counter INT NOT NULL DEFAULT 0
            )
        `);
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS daily_spend (
                spend_key VARCHAR(200) PRIMARY KEY,
                sats INT NOT NULL DEFAULT 0
            )
        `);
        await this.#pool.execute(`
            CREATE TABLE IF NOT EXISTS reservations (
                id BIGINT PRIMARY KEY,
                app_pubkey VARCHAR(128),
                gross_msat BIGINT NOT NULL DEFAULT 0,
                net_msat BIGINT NOT NULL DEFAULT 0,
                created_at BIGINT,
                held TINYINT NOT NULL DEFAULT 0,
                reason TEXT
            )
        `);
    }

    // Every statement above is idempotent and runs on every open, so an
    // existing database gains new tables just by starting up. The version
    // marker is written HERE and nowhere else, the same way
    // #migrateScryptParams owns `scrypt_version` - one transaction, marker
    // written with the work, so a crash half way leaves the database on the
    // version it actually has. Note that this backend never wrote a marker
    // before, so an existing MySQL wallet reports version 0 and is upgraded
    // through every step; that is the honest reading of "version unknown".
    async #migrateSchema() {
        var [rows] = await this.#pool.execute("SELECT v FROM config WHERE k = 'schema_version'");
        var current = rows[0] ? Number(rows[0].v) : 0;
        if (!Number.isInteger(current) || current < 0) current = 0;
        if (current >= SCHEMA_VERSION) return;

        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();
            // v1 → v2 adds `reservations`, which #createSchema has already
            // created. There is no data to move: a process that predates this
            // held its reservations in memory, so an upgrading wallet has
            // nothing committed to recover. The step exists so the marker is
            // accurate for the migrations that come after it.
            await conn.execute(
                "INSERT INTO config (k, v) VALUES ('schema_version', ?) ON DUPLICATE KEY UPDATE v = VALUES(v)",
                [String(SCHEMA_VERSION)]
            );
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    async #initEncryptionKey() {
        var [rows] = await this.#pool.execute("SELECT v FROM config WHERE k = 'encryption_salt'");
        var salt;
        var isExisting = !!rows[0];
        if (isExisting) {
            salt = Buffer.from(rows[0].v, 'hex');
        } else {
            salt = crypto.randomBytes(16);
            await this.#pool.execute("INSERT INTO config (k, v) VALUES ('encryption_salt', ?)", [salt.toString('hex')]);
        }

        // Check if DB was created with legacy scrypt params
        var [vRows] = await this.#pool.execute("SELECT v FROM config WHERE k = 'scrypt_version'");
        if (vRows[0] && vRows[0].v === '2') {
            this.#key = deriveKey(this.#passphrase, salt);
        } else if (!isExisting) {
            // Fresh DB - use strong params from the start
            this.#key = deriveKey(this.#passphrase, salt);
            await this.#pool.execute("INSERT INTO config (k, v) VALUES ('scrypt_version', '2')");
        } else {
            // Existing DB with legacy params - migrate all encrypted data
            var legacyKey = deriveKeyLegacy(this.#passphrase, salt);
            var newKey = deriveKey(this.#passphrase, salt);
            await this.#migrateScryptParams(legacyKey, newKey);
            this.#key = newKey;
        }
    }

    async #migrateScryptParams(oldKey, newKey) {
        var conn = await this.#pool.getConnection();
        try {
            await conn.beginTransaction();

            var [proofs] = await conn.execute('SELECT proof_id, proof_enc FROM proofs');
            for (var p of proofs) {
                await conn.execute('UPDATE proofs SET proof_enc = ? WHERE proof_id = ?',
                    [encryptValue(newKey, decryptValue(oldKey, p.proof_enc)), p.proof_id]);
            }

            var [conns] = await conn.execute('SELECT app_pubkey, data_enc FROM connections');
            for (var c of conns) {
                await conn.execute('UPDATE connections SET data_enc = ? WHERE app_pubkey = ?',
                    [encryptValue(newKey, decryptValue(oldKey, c.data_enc)), c.app_pubkey]);
            }

            var [txs] = await conn.execute('SELECT payment_hash, app_pubkey, data_enc FROM transactions');
            for (var t of txs) {
                await conn.execute('UPDATE transactions SET data_enc = ? WHERE payment_hash = ? AND app_pubkey = ?',
                    [encryptValue(newKey, decryptValue(oldKey, t.data_enc)), t.payment_hash, t.app_pubkey]);
            }

            // Version marker inside transaction - atomic with re-encryption
            await conn.execute("INSERT INTO config (k, v) VALUES ('scrypt_version', '2') ON DUPLICATE KEY UPDATE v = '2'");

            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
    }

    async #isEmpty() {
        var [rows] = await this.#pool.execute('SELECT COUNT(*) as count FROM connections');
        var [rows2] = await this.#pool.execute('SELECT COUNT(*) as count FROM proofs');
        return Number(rows[0].count) === 0 && Number(rows2[0].count) === 0;
    }

    async #migrateFromEncFile() {
        var conn = await this.#pool.getConnection();
        try {
            var blob = fs.readFileSync(this.#stateFile);
            var plaintext = decryptState(this.#passphrase, blob);
            var restored = JSON.parse(plaintext);

            var mints = restored.mints || {};
            var flatProofs = restored.proofs || restored.utxos || [];
            var activeMint = restored.activeMintUrl;

            if (flatProofs.length > 0 && !Object.values(mints).some(m => m.proofs?.length > 0) && activeMint) {
                mints[activeMint] = { proofs: flatProofs, lastHealthy: null };
            }

            await conn.beginTransaction();

            for (var [mintUrl, mintData] of Object.entries(mints)) {
                await conn.execute('INSERT IGNORE INTO mints (url, last_healthy) VALUES (?, ?)', [mintUrl, mintData.lastHealthy || null]);
                for (var p of (mintData.proofs || [])) {
                    await conn.execute('INSERT IGNORE INTO proofs (proof_id, mint_url, amount, proof_enc) VALUES (?, ?, ?, ?)',
                        [proofId(p), mintUrl, p.amount, encryptValue(this.#key, JSON.stringify(p))]);
                }
            }

            if (activeMint) {
                await conn.execute("INSERT INTO config (k, v) VALUES ('active_mint_url', ?) ON DUPLICATE KEY UPDATE v = ?", [activeMint, activeMint]);
            }

            var nwcInfo = restored.nostr_state?.nwc_info || {};
            for (var [appPk, info] of Object.entries(nwcInfo)) {
                if (!isPersistableConnection(appPk, info)) continue;
                var { tx_history, balance, user_pubkey, ...rest } = info;
                await conn.execute(
                    'INSERT INTO connections (app_pubkey, data_enc, user_pubkey, balance) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE data_enc = VALUES(data_enc)',
                    [appPk, encryptValue(this.#key, JSON.stringify({ ...rest, user_pubkey })), user_pubkey || '', balance || 0]
                );
                if (tx_history) {
                    for (var [pmthash, tx] of Object.entries(tx_history)) {
                        await conn.execute(
                            `INSERT INTO transactions (payment_hash, app_pubkey, type, amount, paid, created_at, settled_at, data_enc)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE data_enc = VALUES(data_enc)`,
                            [pmthash, appPk, tx.type || '', tx.amount || 0, tx.paid ? 1 : 0, tx.created_at, tx.settled_at, encryptValue(this.#key, JSON.stringify(tx))]
                        );
                    }
                }
            }

            // Counters and daily spend. Dropping the counters is the dangerous
            // one: NUT-13 derives every blinded message from the seed plus a
            // per-keyset cursor, so a cursor reset to 0 re-derives secrets that
            // are already spent - the mint refuses them as issued, and that
            // ecash is gone. Switching backends must not do that.
            for (var [keysetId, nextCounter] of Object.entries(restored.counters || {})) {
                await conn.execute(
                    'INSERT INTO counters (keyset_id, next_counter) VALUES (?, ?) ON DUPLICATE KEY UPDATE next_counter = ?',
                    [keysetId, nextCounter, nextCounter]
                );
            }
            for (var [spendKey, spentSats] of Object.entries(restored.dailySpend || {})) {
                await conn.execute(
                    'INSERT INTO daily_spend (spend_key, sats) VALUES (?, ?) ON DUPLICATE KEY UPDATE sats = ?',
                    [spendKey, spentSats, spentSats]
                );
            }

            // Open reservations. A wallet that switches backends mid-flight
            // must not lose its committed funds on the way across - that is the
            // same silent forgetting persistence exists to prevent.
            for (var res of Object.values(restored.reservations || {})) {
                if (!Number.isInteger(Number(res?.id))) continue;
                await conn.execute(
                    `INSERT INTO reservations (id, app_pubkey, gross_msat, net_msat, created_at, held, reason)
                     VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE gross_msat = VALUES(gross_msat)`,
                    [
                        Number(res.id), res.pubkey || null,
                        Number(res.grossMsat) || 0, Number(res.netMsat) || 0,
                        Number(res.createdAt) || 0, res.held ? 1 : 0, res.reason || null,
                    ]
                );
            }

            await conn.commit();
            fs.renameSync(this.#stateFile, this.#stateFile + '.migrated');
            console.log(`[MIGRATION] Migrated .enc state to MySQL. Old file renamed to ${this.#stateFile}.migrated`);
        } catch (e) {
            await conn.rollback().catch(() => {});
            console.error('[MIGRATION] Failed to migrate from .enc file:', e.message);
        } finally {
            conn.release();
        }
    }
}
