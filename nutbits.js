// NUTbits - Cashu ecash mint to NWC bridge
// Published by @drshift - https://drshift.dev
// Inspired by https://github.com/supertestnet/bankify
// License: AGPL-3.0 (https://www.gnu.org/licenses/agpl-3.0.html)

// WebSocket polyfill for Node.js < 21 (native WebSocket unavailable)
if (!globalThis.WebSocket) {
    globalThis.WebSocket = (await import('ws')).default;
}

import {
    generateSecretKey, getPublicKey,
    finalizeEvent, verifyEvent,
    Relay,
    nip04, nip44,
    bytesToHex, hexToBytes
} from 'nostr-core';
import { Wallet, sumProofs, MintQuoteState, NetworkError, HttpResponseError, MintOperationError, hasValidDleq } from '@cashu/cashu-ts';
import { createStore } from './store/index.js';
import { encryptState as encryptStateForRecovery } from './store/crypto-utils.js';
import { isRestorableNwcConnection } from './store/connection-utils.js';
import { startApiServer } from './api/server.js';
import { createLedger } from './ledger.js';
import { createKeyedMutex } from './lib/mutex.js';
import { createCounterSource } from './lib/counter-source.js';
import { createInstanceLock, lockPathFor } from './lib/instance-lock.js';
import { pollMeltQuote, meltOutcomeFromPoll } from './lib/melt-poll.js';
import { validateConfig } from './lib/config-validate.js';
import bolt11Lib from 'bolt11';
import crypto from 'crypto';
import fs from 'fs';
import 'dotenv/config';

// ── Configuration ──────────────────────────────────────────────────────────

var config = {
    mintUrls:        (process.env.NUTBITS_MINT_URLS || process.env.NUTBITS_MINT_URL || 'https://mint.minibits.cash/Bitcoin').split(',').map(s => s.trim()).filter(Boolean),
    relays:          (process.env.NUTBITS_RELAYS || 'wss://relay.getalby.com/v1,wss://relay.8333.space').split(',').map(s => s.trim()).filter(Boolean),
    stateFile:       process.env.NUTBITS_STATE_FILE || './nutbits_state.enc',
    statePassphrase: process.env.NUTBITS_STATE_PASSPHRASE || '',
    logLevel:        process.env.NUTBITS_LOG_LEVEL || 'info',
    feeReservePct:   Number(process.env.NUTBITS_FEE_RESERVE_PCT || 1) / 100,
    maxRetries:      Number(process.env.NUTBITS_INVOICE_CHECK_MAX_RETRIES || 60),
    checkInterval:   Number(process.env.NUTBITS_INVOICE_CHECK_INTERVAL_SECS || 20),
    fetchTimeout:    Number(process.env.NUTBITS_FETCH_TIMEOUT_MS || 15000),
    mintTimeout:     Number(process.env.NUTBITS_MINT_TIMEOUT_MS || 60000),
    meltPollBudget:  Number(process.env.NUTBITS_MELT_POLL_BUDGET_MS || 30000),
    maxPaymentSats:  Number(process.env.NUTBITS_MAX_PAYMENT_SATS || 0),
    dailyLimitSats:  Number(process.env.NUTBITS_DAILY_LIMIT_SATS || 0),
    healthCheckInterval: Number(process.env.NUTBITS_HEALTH_CHECK_INTERVAL_MS || 60000),
    failoverCooldown:    Number(process.env.NUTBITS_FAILOVER_COOLDOWN_MS || 10000),
    stateBackend:        process.env.NUTBITS_STATE_BACKEND || 'file',
    sqlitePath:          process.env.NUTBITS_SQLITE_PATH || null,
    mysqlUrl:            process.env.NUTBITS_MYSQL_URL || null,
    seed:                process.env.NUTBITS_SEED || null,
    serviceFeePpm:       Math.max(0, Math.floor(Number(process.env.NUTBITS_SERVICE_FEE_PPM || 0))),
    serviceFeeBase:      Math.max(0, Math.floor(Number(process.env.NUTBITS_SERVICE_FEE_BASE || 0))),
    apiEnabled:          process.env.NUTBITS_API_ENABLED !== 'false',
    apiSocket:           process.env.NUTBITS_API_SOCKET || null,
    apiPort:             process.env.NUTBITS_API_PORT || null,
    apiToken:            process.env.NUTBITS_API_TOKEN || null,
};

// Backward compat: mintUrl = first configured mint
config.mintUrl = config.mintUrls[0];

// Corrected here, before anything reads it. Boot suppresses log output until
// it has finished drawing, so the notes are surfaced on the boot screen and
// logged again once logging is live.
var configNotes = validateConfig(config);

// ── Logging ────────────────────────────────────────────────────────────────

var LOG_LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
var log = {
    _level: LOG_LEVELS[config.logLevel] ?? 2,
    _fmt: (level, msg, data) => {
        var ts = new Date().toISOString();
        var line = `[${ts}] [${level.toUpperCase()}] ${msg}`;
        if (data !== undefined) line += ' ' + JSON.stringify(data);
        return line;
    },
    error: (msg, data) => { if (log._level >= 0) console.error(log._fmt('error', msg, data)); },
    warn:  (msg, data) => { if (log._level >= 1) console.warn(log._fmt('warn', msg, data)); },
    info:  (msg, data) => { if (log._level >= 2) console.log(log._fmt('info', msg, data)); },
    debug: (msg, data) => { if (log._level >= 3) console.log(log._fmt('debug', msg, data)); },
};

// ── Utilities ──────────────────────────────────────────────────────────────

var wait = ms => new Promise(r => setTimeout(r, ms));

// Service fee calculation (outgoing payments only)
var calcServiceFee = (amountSats, connState) => {
    var ppm = connState?.service_fee_ppm ?? config.serviceFeePpm;
    var base = connState?.service_fee_base ?? config.serviceFeeBase;
    if (!ppm && !base) return 0;
    return Math.floor(amountSats * ppm / 1_000_000) + base;
};

var validateMintUrl = url => {
    try {
        var parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('not http(s)');
        return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    } catch (e) {
        throw new Error('Invalid mint URL: ' + url);
    }
};

// ── Security: Event Deduplication (time-windowed) ───────────────────────────

var processedEvents = new Map(); // eventId -> timestamp
var DEDUP_MAX = 10000;
var DEDUP_TTL_MS = 10 * 60 * 1000; // 10 minutes
var isDuplicate = eventId => {
    if (processedEvents.has(eventId)) return true;
    var now = Date.now();
    processedEvents.set(eventId, now);
    // Prune expired entries when map gets large
    if (processedEvents.size > DEDUP_MAX) {
        for (var [id, ts] of processedEvents) {
            if (now - ts > DEDUP_TTL_MS) processedEvents.delete(id);
        }
        // Hard cap: if TTL pruning wasn't enough, drop oldest entries
        if (processedEvents.size > DEDUP_MAX) {
            var excess = processedEvents.size - Math.floor(DEDUP_MAX / 2);
            for (var [id] of processedEvents) {
                if (excess-- <= 0) break;
                processedEvents.delete(id);
            }
        }
    }
    return false;
};

// ── NIP-04 / NIP-44 Encryption Layer ───────────────────────────────────────

var nwcEncrypt = async (privkeyHex, pubkeyHex, plaintext, useNip44 = true) => {
    if (useNip44) {
        var convKey = nip44.getConversationKey(hexToBytes(privkeyHex), pubkeyHex);
        return nip44.encrypt(plaintext, convKey);
    }
    return await nip04.encrypt(privkeyHex, pubkeyHex, plaintext);
};

var nwcDecrypt = async (privkeyHex, pubkeyHex, ciphertext) => {
    // Auto-detect: NIP-04 ciphertext contains "?iv=", NIP-44 does not
    var isNip04 = ciphertext.includes('?iv=');
    if (isNip04) {
        return { plaintext: await nip04.decrypt(privkeyHex, pubkeyHex, ciphertext), nip44: false };
    }
    var convKey = nip44.getConversationKey(hexToBytes(privkeyHex), pubkeyHex);
    return { plaintext: nip44.decrypt(ciphertext, convKey), nip44: true };
};

// ── Invoice Helpers ────────────────────────────────────────────────────────

var getInvoicePmthash = invoice => {
    var decoded = bolt11Lib.decode(invoice);
    for (var i = 0; i < decoded.tags.length; i++) {
        if (decoded.tags[i].tagName == 'payment_hash') return decoded.tags[i].data.toString();
    }
};

var getInvoiceDescription = invoice => {
    try {
        var decoded = bolt11Lib.decode(invoice);
        for (var i = 0; i < decoded.tags.length; i++) {
            if (decoded.tags[i].tagName == 'description') return decoded.tags[i].data.toString();
        }
    } catch (e) {}
    return '';
};

var getInvoiceDeschash = invoice => {
    try {
        var decoded = bolt11Lib.decode(invoice);
        for (var i = 0; i < decoded.tags.length; i++) {
            if (decoded.tags[i].tagName == 'purpose_commit_hash') return decoded.tags[i].data.toString();
        }
    } catch (e) {}
    return '';
};

// ── Multi-Mint Manager ────────────────────────────────────────────────────

var mintManager = {
    wallets: new Map(),       // mintUrl -> Wallet instance
    activeMintUrl: null,      // currently active mint URL
    mintHealth: new Map(),    // mintUrl -> { healthy, lastCheck, consecutiveFailures, lastError }
    mintCaps: new Map(),      // mintUrl -> { nut09, nut12, nut15, nut17, nut20 }
    orderedMints: [],         // validated mint URLs in priority order
    getActiveWallet: () => mintManager.wallets.get(mintManager.activeMintUrl),
};

// The per-mint payment lock is held across the melt, and nothing in cashu-ts
// bounds that call - so a mint that accepts a connection and then stops
// answering used to block every payment on that mint for the life of the
// process, with each queued payment holding its reservation open behind it.
//
// Racing a timer does not cancel the request; it stops waiting for it. That is
// exactly the ambiguous case the ledger already models: the funds stay
// committed until an operator resolves them.
//
// `timeoutMs` bounds one call more tightly than the global allowance. The melt
// quote poll spends a fixed budget over several calls, so each gets what is
// left of it - otherwise the last call could outlast the budget it belongs to.
var withMintTimeout = (promise, label, timeoutMs) => {
    var limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : config.mintTimeout;
    var timer;
    var timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(Object.assign(new Error(`${label} timed out after ${limit}ms`), { mintTimeout: true })),
            limit
        );
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

var isMintDownError = e => {
    // MintOperationError extends HttpResponseError, so check it first - if the mint
    // responded with a protocol error, it's actually up (not a connectivity issue)
    if (e instanceof MintOperationError) return false;
    if (e instanceof NetworkError) return true;
    if (e instanceof HttpResponseError) return true;
    var msg = e?.message || '';
    return msg.includes('ECONNREFUSED') || msg.includes('fetch failed') || msg.includes('ETIMEDOUT') || msg.includes('ENOTFOUND');
};

var checkMintHealth = async mintUrl => {
    try {
        var w = mintManager.wallets.get(mintUrl);
        if (!w) return false;
        await w.mint.getInfo();
        mintManager.mintHealth.set(mintUrl, { healthy: true, lastCheck: Date.now(), consecutiveFailures: 0, lastError: null });
        return true;
    } catch (e) {
        var prev = mintManager.mintHealth.get(mintUrl) || { consecutiveFailures: 0 };
        mintManager.mintHealth.set(mintUrl, {
            healthy: false, lastCheck: Date.now(),
            consecutiveFailures: prev.consecutiveFailures + 1,
            lastError: e.message,
        });
        return false;
    }
};

var failoverToNextMint = async failedMintUrl => {
    log.warn('FAILOVER: mint is down, attempting switch', { failed: failedMintUrl });
    mintManager.mintHealth.set(failedMintUrl, {
        healthy: false, lastCheck: Date.now(), consecutiveFailures: 999, lastError: 'triggered failover',
    });

    for (var url of mintManager.orderedMints) {
        if (url === failedMintUrl) continue;
        var health = mintManager.mintHealth.get(url);
        if (health && !health.healthy && (Date.now() - health.lastCheck) < config.failoverCooldown) continue;

        try {
            var wallet = mintManager.wallets.get(url);
            if (!wallet) {
                wallet = createWalletForMint(url);
                mintManager.wallets.set(url, wallet);
            }
            await wallet.loadMint();
            detectMintCaps(wallet, url);
            var oldMint = mintManager.activeMintUrl;
            mintManager.activeMintUrl = url;
            mintManager.mintHealth.set(url, { healthy: true, lastCheck: Date.now(), consecutiveFailures: 0, lastError: null });
            log.warn('FAILOVER: switched mint', { from: oldMint, to: url });
            await store.setActiveMintUrl(url);
            return true;
        } catch (e) {
            log.warn('FAILOVER: candidate mint also down', { mint: url, error: e.message });
            mintManager.mintHealth.set(url, { healthy: false, lastCheck: Date.now(), consecutiveFailures: 1, lastError: e.message });
        }
    }
    log.error('FAILOVER: ALL MINTS DOWN - no healthy mint available');
    return false;
};

var withFailover = async (operation, operationName) => {
    try {
        return await operation();
    } catch (e) {
        if (isMintDownError(e) && mintManager.orderedMints.length > 1) {
            log.warn(`${operationName}: mint error, attempting failover`, { error: e.message });
            var switched = await failoverToNextMint(mintManager.activeMintUrl);
            if (switched) return await operation();
        }
        throw e;
    }
};

var getWalletForMint = mintUrl => {
    return mintManager.wallets.get(mintUrl) || mintManager.getActiveWallet();
};

// ── NUT Helpers ───────────────────────────────────────────────────────────

// NUT-06: Detect mint capabilities after loadMint
var detectMintCaps = (wallet, mintUrl) => {
    try {
        var info = wallet.getMintInfo();
        var caps = {
            nut09: !!info.isSupported(9)?.supported,
            nut12: !!info.isSupported(12)?.supported,
            nut15: !!info.isSupported(15)?.supported,
            nut17: !!info.isSupported(17)?.supported,
            nut20: !!info.isSupported(20)?.supported,
        };
        mintManager.mintCaps.set(mintUrl, caps);
        log.info('NUT-06: mint capabilities', { mint: mintUrl, ...caps });
        if (info.motd) log.info('mint MOTD', { mint: mintUrl, motd: info.motd });
        return caps;
    } catch (e) {
        log.debug('NUT-06: could not detect capabilities', { mint: mintUrl, error: e.message });
        return {};
    }
};

// NUT-12: Verify DLEQ proofs on minted/received tokens
var verifyProofsDleq = (proofs, wallet, mintUrl) => {
    var caps = mintManager.mintCaps.get(mintUrl);
    if (!caps?.nut12) return proofs;

    var verified = [];
    for (var p of proofs) {
        if (!p.dleq) {
            verified.push(p); // accept proofs without DLEQ (mint may omit it)
            continue;
        }
        try {
            if (hasValidDleq(p, wallet.getKeyset(p.id))) {
                verified.push(p);
            } else {
                log.error('NUT-12: INVALID DLEQ - proof rejected', { mint: mintUrl, amount: p.amount });
            }
        } catch (e) {
            // Verification error (not invalid DLEQ) - accept proof to avoid losing funds
            log.warn('NUT-12: DLEQ check error, accepting proof', { error: e.message, mint: mintUrl, amount: p.amount });
            verified.push(p);
        }
    }
    return verified;
};

// NUT-13: Counter source for deterministic secrets (backed by store).
//
// ONE source for every wallet, on purpose. It is stateless - the cursor lives
// in the store - but it carries the per-keyset lock that keeps a reservation
// atomic, and a lock only serializes the callers that share it. cashu-ts calls
// into this re-entrantly from mintProofsBolt11, wallet.send and
// meltProofsBolt11, which run concurrently. See lib/counter-source.js for the
// full argument and the lock order.
//
// `store` is read late: this is built at module load, the backend is not
// wired up until boot.
var counterSource = createCounterSource({ getStore: () => store, log });

// NUT-13: Create wallet with seed if configured
var createWalletForMint = (mintUrl) => {
    var opts = config.seed ? {
        bip39seed: hexToBytes(config.seed),
        secretsPolicy: 'deterministic',
        counterSource,
    } : {};
    return new Wallet(mintUrl, opts);
};

// ── Store + Payment Lock ──────────────────────────────────────────────────

var store = null;        // initialized at startup
var ledger = null;       // initialized at startup, immediately after the store
var instanceLock = null; // held for the lifetime of the process

// Serializes proof selection per mint, so two melts can never pick the same
// proofs. This protects the PROOF POOL. It says nothing about which connection
// is allowed to spend - that is the ledger's job, and the ledger lock is always
// taken and released outside this one.
var withPaymentLock = createKeyedMutex();

// Serializes minting per quote. checkAndMintTokens is reachable from four
// independent callers for the same quote (the poll loop, the NUT-17 socket,
// NWC lookup_invoice, and POST /receive/check), and it both adds proofs and
// credits an allocation - so two of them racing could credit twice.
var withQuoteLock = createKeyedMutex();

// Serializes pay_invoice per (connection, invoice). Event deduplication keys on
// the Nostr event id, so two DIFFERENT events asking to pay the SAME invoice
// were never serialized against each other.
var withInvoiceLock = createKeyedMutex();

// LOCK ORDER, whole process:
//
//   withInvoiceLock(connection + invoice)   outermost, held across the payment
//     -> ledger lock                        taken and RELEASED before the mint
//     -> withPaymentLock(mintUrl)  or  withQuoteLock(quote)
//        -> NUT-13 counter lock(keysetId)   inside cashu-ts, see lib/counter-source.js
//           -> store lock                   (FileStore write mutex / SQL row lock)
//
// Every level is a leaf below the one above it and nothing acquires upwards, so
// the order cannot cycle. Only withInvoiceLock, withPaymentLock and
// withQuoteLock are ever held across a mint call; the ledger lock and the
// counter lock are not - that is what keeps a slow mint from freezing balance
// reads and every other connection's accounting.

// Fields a caller may set on a connection at creation time. Anything not
// listed here is owned by createNWCconnection itself (keys, NWC string,
// tx history) or by the ledger (dedicated_balance_msat after creation).
var CONNECTION_PROFILE_FIELDS = [
    'label', 'created_at', 'dedicated', 'dedicated_balance_msat',
    'max_daily_sats', 'max_payment_sats', 'service_fee_ppm', 'service_fee_base',
];

// ── NUTbits Core ───────────────────────────────────────────────────────────

var nutbits = {
    state: {
        nostr_state: {
            pools: {},
            nwc_info: {},   // In-memory cache, synced with store
        },
    },
    get wallet() { return mintManager.getActiveWallet(); },

    // ── NWC Notifications (NIP-47) ────────────────────────────────────

    broadcastToConnection: async (event, app_pubkey) => {
        var relays = nutbits.state.nostr_state.pools[app_pubkey];
        if (!relays || !Array.isArray(relays)) return 0;
        var sent = 0;
        for (var relay of relays) {
            try {
                if (relay.connected) { await relay.publish(event); sent++; }
            } catch (e) {
                log.warn('notification publish failed', { url: relay.url, error: e.message });
            }
        }
        return sent;
    },

    sendNotification: async (app_pubkey, notificationType, transaction) => {
        var info = nutbits.state.nostr_state.nwc_info[app_pubkey];
        if (!info) return;
        var payload = JSON.stringify({
            notification_type: notificationType,
            notification: transaction,
        });
        var useNip44 = info.useNip44 ?? true;
        var encrypted = await nwcEncrypt(info.app_privkey, info.user_pubkey, payload, useNip44);
        var event = finalizeEvent({
            kind: useNip44 ? 23197 : 23196,
            content: encrypted,
            tags: [['p', info.user_pubkey]],
            created_at: Math.floor(Date.now() / 1000),
        }, hexToBytes(info.app_privkey));
        var sent = await nutbits.broadcastToConnection(event, app_pubkey);
        log.info('NWC notification sent', { type: notificationType, nip44: useNip44, relaysSent: sent });
    },

    formatTx: tx => {
        var result = {
            type: tx.type,
            state: tx.err_msg ? 'failed' : tx.settled_at ? 'settled' : 'pending',
            invoice: tx.invoice,
            description: tx.description || '',
            description_hash: tx.description_hash || '',
            preimage: tx.preimage || '',
            payment_hash: tx.payment_hash,
            amount: tx.amount,
            fees_paid: tx.fees_paid || 0,
            created_at: tx.created_at,
            expires_at: tx.expires_at,
            settled_at: tx.settled_at || null,
            metadata: tx.metadata || {},
        };
        // Optional: include service_fee if present (non-standard NIP-47 extension)
        if (tx.service_fee) result.service_fee = tx.service_fee;
        return result;
    },

    // ── Cashu Wallet (via cashu-ts SDK) ────────────────────────────────

    initWallet: async () => {
        mintManager.orderedMints = config.mintUrls.map(validateMintUrl);

        // Ensure each mint has a store entry
        for (var url of mintManager.orderedMints) {
            await store.ensureMint(url);
        }

        // Restore activeMintUrl from store (may have been persisted)
        var savedActiveMint = await store.getActiveMintUrl();
        if (savedActiveMint && mintManager.orderedMints.includes(savedActiveMint)) {
            mintManager.activeMintUrl = savedActiveMint;
        }

        // Populate in-memory NWC connection cache from store
        nutbits.state.nostr_state.nwc_info = await store.getAllConnections();

        // Try mints in priority order until one responds
        for (var url of mintManager.orderedMints) {
            try {
                var wallet = createWalletForMint(url);
                await wallet.loadMint();
                mintManager.wallets.set(url, wallet);
                mintManager.activeMintUrl = url;
                mintManager.mintHealth.set(url, { healthy: true, lastCheck: Date.now(), consecutiveFailures: 0, lastError: null });
                await store.setMintInfo(url, { lastHealthy: Date.now() });
                await store.setActiveMintUrl(url);
                var info = wallet.getMintInfo();
                detectMintCaps(wallet, url);
                log.info('cashu wallet initialized', { mint: url, name: info.name, version: info.version, keyset: wallet.keysetId });
                break;
            } catch (e) {
                log.warn('mint unreachable at startup, trying next', { mint: url, error: e.message });
                mintManager.mintHealth.set(url, { healthy: false, lastCheck: Date.now(), consecutiveFailures: 1, lastError: e.message });
            }
        }

        if (!mintManager.activeMintUrl) {
            log.error('ALL MINTS UNREACHABLE AT STARTUP');
            process.exit(1);
        }

        // Pre-create remaining wallets (loaded on demand / failover)
        for (var url of mintManager.orderedMints) {
            if (!mintManager.wallets.has(url)) {
                mintManager.wallets.set(url, createWalletForMint(url));
            }
        }

        if (mintManager.orderedMints.length > 1) {
            log.info('multi-mint failover configured', {
                active: mintManager.activeMintUrl,
                total: mintManager.orderedMints.length,
                mints: mintManager.orderedMints,
            });
        }
    },

    getBalance: async () => sumProofs(await store.getProofs(mintManager.activeMintUrl)),

    getBalanceMsat: async () => sumProofs(await store.getProofs(mintManager.activeMintUrl)) * 1000,

    // Sync versions for non-async contexts (uses cached proofs from last store read)
    _cachedBalance: 0,
    getBalanceSync: () => nutbits._cachedBalance,
    refreshBalance: async () => {
        nutbits._cachedBalance = sumProofs(await store.getProofs(mintManager.activeMintUrl));
        return nutbits._cachedBalance;
    },

    // Create a Lightning invoice via the mint (NUT-4)
    createInvoice: async amountSats => {
        var quote = await withFailover(
            () => nutbits.wallet.createMintQuoteBolt11(amountSats),
            'createInvoice'
        );
        // Tag quote with originating mint so we can check it on the right wallet
        quote._mintUrl = mintManager.activeMintUrl;
        log.info('mint quote created', { amount: amountSats, quote: quote.quote, mint: mintManager.activeMintUrl });
        return quote;
    },

    // Check if a mint quote has been paid, and mint tokens if so (NUT-4)
    // Uses the originating mint's wallet (not necessarily the active one)
    // Serialized per quote: four independent callers can race on the same
    // quote (the poll loop, the NUT-17 socket, NWC lookup_invoice, and
    // POST /receive/check), and this both adds proofs and credits an
    // allocation. Without the lock two of them could credit the same payment.
    checkAndMintTokens: async (quote, app_pubkey, maxRetries = 3) => withQuoteLock(quote?.quote || 'unknown-quote', async () => {
        var quoteMintUrl = quote._mintUrl || mintManager.activeMintUrl;
        var quoteWallet = getWalletForMint(quoteMintUrl);
        for (var attempt = 0; attempt < maxRetries; attempt++) {
            try {
                // Bounded: this is a read, so giving up on it costs nothing.
                var status = await withMintTimeout(quoteWallet.checkMintQuoteBolt11(quote.quote), 'mint quote check');
                if (status.state === MintQuoteState.PAID) {
                    // NOT bounded, deliberately. Abandoning a mint mid-flight
                    // can leave proofs issued that we never stored, and the
                    // retry would use a fresh NUT-13 counter - different blinded
                    // messages, so the mint refuses an already-issued quote and
                    // the ecash is lost. A hang here blocks only this quote
                    // (withQuoteLock is keyed per quote), not other payments.
                    var proofs = await quoteWallet.mintProofsBolt11(amountFromQuote(quote), quote.quote);
                    // NUT-12: verify DLEQ proofs
                    proofs = verifyProofsDleq(proofs, quoteWallet, quoteMintUrl);
                    // Store proofs under the originating mint
                    await store.addProofs(quoteMintUrl, proofs);
                    await nutbits.refreshBalance();
                    log.info('tokens minted', { amount: sumProofs(proofs), proofs: proofs.length, mint: quoteMintUrl });
                    // Update NWC balance + send payment_received notification
                    if (app_pubkey && nutbits.state.nostr_state.nwc_info[app_pubkey]) {
                        var connState = nutbits.state.nostr_state.nwc_info[app_pubkey];
                        var pmthash = getInvoicePmthash(quote.request);
                        var txEntry = connState.tx_history[pmthash];
                        if (txEntry) {
                            txEntry.settled_at = Math.floor(Date.now() / 1000);
                            txEntry.paid = true;
                            await store.updateTx(app_pubkey, pmthash, { settled_at: txEntry.settled_at, paid: true });
                            // NIP-47 notification: payment_received
                            nutbits.sendNotification(app_pubkey, 'payment_received', nutbits.formatTx(txEntry)).catch(e =>
                                log.debug('payment_received notification failed', { error: e.message })
                            );
                        }

                        // Dedicated connections credit incoming payments to their
                        // own allocation. Credit the ecash we ACTUALLY received,
                        // not the amount the invoice claimed: the pool grew by
                        // exactly this much, so the allocation must too, and the
                        // invariant stays exact by construction.
                        if (connState.dedicated) {
                            await ledger.credit(app_pubkey, sumProofs(proofs) * 1000);
                        } else {
                            var bal = await nutbits.getBalanceMsat();
                            connState.balance = bal;
                            await store.updateConnection(app_pubkey, { balance: bal });
                        }
                    }
                    return true;
                }
                return false;
            } catch (e) {
                log.error('checkAndMintTokens failed', { error: e.message, attempt: attempt + 1, mint: quoteMintUrl });
                if (attempt < maxRetries - 1) await wait(3000 * (attempt + 1));
            }
        }
        log.error('checkAndMintTokens: ALL RETRIES EXHAUSTED', { quote: quote.quote, mint: quoteMintUrl });
        return false;
    }),

    // Poll for invoice payment (NUT-4) - iterative to avoid stack overflow
    pollInvoice: async (quote, app_pubkey) => {
        for (var attempt = 0; attempt < config.maxRetries; attempt++) {
            try {
                var minted = await nutbits.checkAndMintTokens(quote, app_pubkey);
                if (minted) return;
            } catch (e) {
                log.error('pollInvoice error', { error: e.message });
            }
            // Check expiry
            var pmthash = getInvoicePmthash(quote.request);
            var txEntry = nutbits.state.nostr_state.nwc_info[app_pubkey]?.tx_history?.[pmthash];
            if (txEntry?.expires_at && Math.floor(Date.now() / 1000) >= txEntry.expires_at) {
                log.info('pollInvoice: invoice expired', { pmthash });
                return;
            }
            await wait(config.checkInterval * 1000);
        }
        log.warn('pollInvoice: max retries', { quote: quote.quote });
    },

    // NUT-17: Wait for invoice payment via WebSocket (with polling fallback)
    waitForPayment: async (quote, app_pubkey) => {
        var quoteMintUrl = quote._mintUrl || mintManager.activeMintUrl;
        var quoteWallet = getWalletForMint(quoteMintUrl);
        var caps = mintManager.mintCaps.get(quoteMintUrl);

        if (caps?.nut17) {
            try {
                log.debug('NUT-17: subscribing to mint quote', { quote: quote.quote, mint: quoteMintUrl });
                await quoteWallet.on.onceMintPaid(quote.quote, {
                    timeoutMs: config.maxRetries * config.checkInterval * 1000,
                });
                log.info('NUT-17: invoice paid (WebSocket)', { quote: quote.quote });
                await nutbits.checkAndMintTokens(quote, app_pubkey, 5);
            } catch (e) {
                log.warn('NUT-17: WebSocket subscription failed, trying poll fallback', { error: e.message });
                await nutbits.pollInvoice(quote, app_pubkey);
            }
        } else {
            await nutbits.pollInvoice(quote, app_pubkey);
        }
    },

    // NUT-09: Restore proofs from seed for a specific mint
    restoreFromSeed: async (mintUrl) => {
        if (!config.seed) return [];
        var caps = mintManager.mintCaps.get(mintUrl);
        if (!caps?.nut09) {
            log.debug('NUT-09: mint does not support restore', { mint: mintUrl });
            return [];
        }
        try {
            var wallet = getWalletForMint(mintUrl);
            var result = await wallet.batchRestore();
            if (result.proofs.length > 0) {
                await store.addProofs(mintUrl, result.proofs);
                await nutbits.refreshBalance();
                log.info('NUT-09: restored proofs from seed', { mint: mintUrl, count: result.proofs.length, sats: sumProofs(result.proofs) });
            } else {
                log.debug('NUT-09: no proofs to restore', { mint: mintUrl });
            }
            return result.proofs;
        } catch (e) {
            log.error('NUT-09: restore failed', { mint: mintUrl, error: e.message });
            return [];
        }
    },

    // Pay a Lightning invoice via the mint (NUT-5)
    // Wrapped in per-mint payment lock to prevent concurrent proof selection
    // `maxMeltMsat` is the ceiling the ledger committed for the melt itself
    // (service fee excluded, since no proofs leave the pool for it). The
    // reservation is sized from a percentage estimate, but the mint quotes its
    // OWN fee_reserve - and if that is larger, spending anyway would take the
    // difference out of other connections' backing. So the quote is checked
    // against the ceiling before any proof moves.
    payInvoice: async (invoice, app_pubkey, maxMeltMsat) => {
        // Snapshot mint URL and wallet BEFORE entering lock - these must not change mid-payment
        var payMintUrl = mintManager.activeMintUrl;
        var payWallet = mintManager.wallets.get(payMintUrl);

        // Nothing has been attempted, so every failure below is a definite no:
        // `settled: false` releases the reservation. Only a failure AFTER the
        // melt is in flight is ambiguous, and those are handled further down.
        var notPaid = error => ({ success: false, settled: false, error });

        if (!payWallet) return notPaid('no wallet for active mint');

        return withPaymentLock(payMintUrl, async () => {
            var decoded, amountSats;
            try {
                decoded = bolt11Lib.decode(invoice);
                amountSats = decoded.satoshis;
            } catch (e) {
                return notPaid(`cannot decode invoice: ${e.message}`);
            }
            if (!amountSats) return notPaid('amountless invoices not supported');

            // Get melt quote - use snapshotted wallet, no failover mid-payment
            var meltQuote;
            try {
                meltQuote = await withMintTimeout(payWallet.createMeltQuoteBolt11(invoice), 'melt quote');
            } catch (e) {
                if (isMintDownError(e) && mintManager.orderedMints.length > 1) {
                    await failoverToNextMint(payMintUrl);
                }
                return notPaid(e.message);
            }
            var totalNeeded = meltQuote.amount + meltQuote.fee_reserve;

            if (maxMeltMsat !== undefined && (totalNeeded * 1000) > maxMeltMsat) {
                return notPaid(
                    `payment would cost ${totalNeeded} sats including the mint's ` +
                    `${meltQuote.fee_reserve} sat fee reserve, more than the ` +
                    `${Math.floor(maxMeltMsat / 1000)} sats available for it ` +
                    `(raise NUTBITS_FEE_RESERVE_PCT)`
                );
            }

            var activeProofs = await store.getProofs(payMintUrl);
            var balance = sumProofs(activeProofs);
            if (totalNeeded > balance) {
                return notPaid(`insufficient balance: need ${totalNeeded} sats (inc. ${meltQuote.fee_reserve} fee reserve), have ${balance}`);
            }

            // Select proofs and swap them out. Still no melt, so a failure here
            // is a definite no - and swapProofs is atomic per backend, so there
            // is nothing half-done to restore.
            var keep, send;
            try {
                var selected = await payWallet.send(totalNeeded, activeProofs);
                keep = selected.keep;
                send = selected.send;
                await store.swapProofs(payMintUrl, { remove: activeProofs, add: keep });
            } catch (e) {
                return notPaid(e.message);
            }

            // Helper: restore proofs on failure - MUST NEVER THROW (funds safety)
            var restoreProofs = async (proofsToRestore) => {
                try {
                    await store.addProofs(payMintUrl, proofsToRestore);
                } catch (restoreErr) {
                    // Last resort: write proofs to an encrypted recovery file (never log secrets)
                    log.error('CRITICAL: failed to restore proofs after payment failure', {
                        error: restoreErr.message,
                        mint: payMintUrl,
                        proofCount: proofsToRestore.length,
                        totalSats: sumProofs(proofsToRestore),
                    });
                    try {
                        var recoveryPath = (config.stateFile || './nutbits_state.enc') + '.recovery-' + Date.now() + '.enc';
                        var recoveryBlob = encryptStateForRecovery(config.statePassphrase, JSON.stringify(proofsToRestore));
                        fs.writeFileSync(recoveryPath, recoveryBlob, { mode: 0o600 });
                        log.error('CRITICAL: proofs written to encrypted recovery file', { path: recoveryPath });
                    } catch (writeErr) {
                        log.error('CRITICAL: could not write recovery file - proofs may be lost', { error: writeErr.message });
                    }
                }
                await nutbits.refreshBalance();
            };

            // ── Ambiguous melt: ask the mint (NUT-05) ──────────────────────
            //
            // Past this point the proofs are already at the mint, so "we do not
            // know" is expensive: the ledger holds the funds until an operator
            // resolves them by hand. But the melt quote outlives the melt
            // request, and its state is the mint's own account of what
            // happened - so ask, and only what the mint will not answer stays a
            // hold.
            //
            // `fallbackRestore` is what this caller would have done unasked. It
            // applies ONLY when no poll produced a state at all: a mint that
            // answers PENDING has told us it holds the proofs, and handing them
            // back then is the very hazard this exists to close.
            var resolveAmbiguousMelt = async (reason, fallbackRestore) => {
                var poll = await pollMeltQuote({
                    // Each read is capped by what is left of the budget as well
                    // as the usual per-call bound, so the loop cannot outlast
                    // the budget - it runs with the per-mint payment lock held.
                    check: remainingMs => withMintTimeout(
                        payWallet.checkMeltQuoteBolt11(meltQuote.quote),
                        'melt quote check',
                        Math.min(config.mintTimeout, remainingMs)
                    ),
                    budgetMs: config.meltPollBudget,
                });
                var decision = meltOutcomeFromPoll(poll, fallbackRestore);

                if (decision.settled === true) {
                    // The mint spent the proofs. Change from an overpaid fee
                    // reserve came back as blinded signatures we can no longer
                    // unblind - the melt call that held the blinding factors is
                    // gone - so everything handed over is recorded as spent.
                    // Understating it would let the difference be spent twice;
                    // the change is still recoverable with `nutbits restore`.
                    //
                    // The cache refresh is swallowed on purpose: this answer is
                    // the only record that the money moved, and losing it to a
                    // failed store read would hold funds that are already gone.
                    try { await nutbits.refreshBalance(); } catch (refreshErr) {
                        log.warn('balance refresh failed after a polled melt', { error: refreshErr.message });
                    }
                    log.warn('melt resolved as PAID by quote poll - proofs NOT restored', {
                        mint: payMintUrl, quote: meltQuote.quote, polls: poll.polls,
                        sats: sumProofs(send), reason,
                    });
                    return {
                        success: true,
                        settled: true,
                        preimage: poll.quote?.payment_preimage ?? null,
                        spent_msat: sumProofs(send) * 1000,
                        fees_paid: (totalNeeded - amountSats) * 1000,
                    };
                }

                if (decision.restore) await restoreProofs(send);

                if (decision.settled === false) {
                    log.info('melt resolved as UNPAID by quote poll - proofs restored', {
                        mint: payMintUrl, quote: meltQuote.quote, polls: poll.polls, reason,
                    });
                    return {
                        success: false,
                        settled: false,
                        error: `${reason} (the mint reports the melt quote UNPAID)`,
                    };
                }

                log.error('CRITICAL: melt outcome still unknown after polling the quote', {
                    mint: payMintUrl,
                    quote: meltQuote.quote,
                    state: poll.state || 'no answer',
                    polls: poll.polls,
                    pollError: poll.error,
                    sats: sumProofs(send),
                    proofs: send.length,
                    restored: decision.restore,
                    action: decision.restore
                        ? 'check the mint, then resolve the held payment'
                        : 'check the mint, then recover with: nutbits restore',
                });
                return { success: false, settled: null, error: reason };
            };

            // The quote fitted the ledger's ceiling, but proof selection can hand
            // over more than the quote asked for. Melting that would debit past
            // the commitment, and the ledger can only absorb the difference by
            // clamping - which takes it out of another connection's backing.
            // Nothing has been melted yet, so this is still a clean refusal.
            var committedSats = sumProofs(send);
            if (maxMeltMsat !== undefined && (committedSats * 1000) > maxMeltMsat) {
                await restoreProofs(send);
                return notPaid(
                    `proof selection needs ${committedSats} sats for a ${totalNeeded} sat payment, ` +
                    `more than the ${Math.floor(maxMeltMsat / 1000)} sats committed`
                );
            }

            try {
                var meltResult = await withMintTimeout(payWallet.meltProofsBolt11(meltQuote, send), 'melt');
                if (meltResult.quote.state === 'PAID') {
                    if (meltResult.change && meltResult.change.length) {
                        var verifiedChange = verifyProofsDleq(meltResult.change, payWallet, payMintUrl);
                        await store.addProofs(payMintUrl, verifiedChange);
                    }
                    await nutbits.refreshBalance();
                    log.info('payment succeeded', { preimage: meltResult.quote.payment_preimage, paid: amountSats, mint: payMintUrl });
                    // What actually left the pool: the proofs we handed over,
                    // less the change that came back. The caller must not
                    // recompute this from the invoice amount - the mint quotes
                    // its own figure, and any drift between the two is a debit
                    // that does not match the proofs it is supposed to record.
                    var changeSats = sumProofs(meltResult.change || []);
                    return {
                        success: true,
                        settled: true,
                        preimage: meltResult.quote.payment_preimage,
                        spent_msat: (sumProofs(send) - changeSats) * 1000,
                        fees_paid: (totalNeeded - amountSats - changeSats) * 1000,
                    };
                }

                // `settled` tells the ledger whether the money moved:
                //   true  - it did          false - it definitely did not
                //   null  - we do not know, so the funds stay committed
                // UNPAID is the mint's own definite no and needs no second
                // opinion. Anything else - PENDING included - used to restore
                // the proofs on a melt the mint had just said it was still
                // working on; now the quote settles it, and the proofs stay
                // gone unless the mint says otherwise.
                if (meltResult.quote.state === 'UNPAID') {
                    await restoreProofs(send);
                    return {
                        success: false,
                        settled: false,
                        error: `mint reported quote state: ${meltResult.quote.state}`,
                    };
                }
                log.error('melt outcome unknown - mint reported neither PAID nor UNPAID', {
                    state: meltResult.quote.state, mint: payMintUrl,
                });
                return await resolveAmbiguousMelt(`mint reported quote state: ${meltResult.quote.state}`, false);
            } catch (e) {
                // On a TIMEOUT the melt is known to be in flight, so the proofs
                // must not come back: re-adding proofs the mint is about to spend
                // would overstate the balance and fail later payments for reasons
                // nobody can explain. Racing a timer never cancelled the request,
                // only stopped waiting for it - so the quote is the one place
                // that can still say how it ended.
                if (e.mintTimeout) {
                    log.error('melt timed out with proofs in flight - asking the mint', {
                        mint: payMintUrl,
                        sats: sumProofs(send),
                        proofs: send.length,
                    });
                    return await resolveAmbiguousMelt(e.message, false);
                }
                // Any other throw is ambiguous too, and the melt may never have
                // been sent - which is why this is the one path that still falls
                // back to restoring. It asks first: the throw can also come from
                // the change handling AFTER a paid melt, and restoring there
                // hands back ecash the mint has already spent.
                log.error('melt failed, resolving against the melt quote', { error: e.message, stack: e.stack, name: e.name, status: e.status, code: e.code });
                return await resolveAmbiguousMelt(e.message, true);
            }
        });
    },


    // ── NWC Connection ─────────────────────────────────────────────────────

    // `profile` carries everything the caller wants the connection to be born
    // with. It is applied BEFORE the record is persisted and before any relay
    // subscription starts, and the new pubkey is returned rather than inferred.
    // Both matter: setting `dedicated` afterwards left a window in which a live
    // connection had full shared-wallet access, and callers that diffed the key
    // map to find "the new one" could attribute the wrong connection when two
    // creations overlapped.
    createNWCconnection: async (mymint, permissions = ['pay_invoice', 'get_balance', 'make_invoice', 'lookup_invoice', 'list_transactions', 'get_info'], myrelays = config.relays, app_pubkey, waitForRelayReady = true, profile = null) => {
        mymint = validateMintUrl(mymint);

        var getRecipientFromNostrEvent = event => {
            for (var i = 0; i < event.tags.length; i++) {
                if (event.tags[i]?.[0] === 'p' && event.tags[i][1]) return event.tags[i][1];
            }
        };

        // ── NIP-47 Response Helpers ─────────────────────────────────────

        var nwcResult = (method, result) => ({ result_type: method, error: null, result });
        var nwcError = (method, code, message) => ({ result_type: method, error: { code, message }, result: null });

        var getTxState = tx => {
            if (tx.err_msg) return 'failed';
            if (tx.settled_at) return 'settled';
            return 'pending';
        };

        var formatTransaction = tx => ({
            type: tx.type,
            state: getTxState(tx),
            invoice: tx.invoice,
            description: tx.description || '',
            description_hash: tx.description_hash || '',
            preimage: tx.preimage || '',
            payment_hash: tx.payment_hash,
            amount: tx.amount,
            fees_paid: tx.fees_paid || 0,
            created_at: tx.created_at,
            expires_at: tx.expires_at,
            settled_at: tx.settled_at || null,
            metadata: tx.metadata || {},
        });

        // Track whether each client prefers NIP-44
        var clientUsesNip44 = {};

        // Cached blockheight/hash to avoid hammering mempool.space
        var blockCache = { height: 0, hash: '', ts: 0 };

        var sendNWCResponse = async (state, replyObj, eventPubkey, eventId, app_pubkey) => {
            var reply = JSON.stringify(replyObj);
            var useNip44 = clientUsesNip44[eventPubkey] ?? true;
            log.info('NWC response', { method: replyObj.result_type, hasError: !!replyObj.error, nip44: useNip44 });
            var encrypted = await nwcEncrypt(state['app_privkey'], eventPubkey, reply, useNip44);
            var event = finalizeEvent({
                kind: 23195,
                content: encrypted,
                tags: [['p', eventPubkey], ['e', eventId]],
                created_at: Math.floor(Date.now() / 1000),
            }, hexToBytes(state['app_privkey']));
            var sent = await broadcastEvent(event, app_pubkey);
            log.debug('NWC response published', { relaysSent: sent, responseId: event.id });
        };

        // ── Daily spend tracking (persisted to store) ────────────────
        // Keyed on the pubkey the event was addressed to, never the closure's.
        // They normally match because the relay subscription filters on '#p',
        // but nothing re-checks that, and charging the wrong connection's daily
        // limit would be silent.
        var trackSpend = async (pubkey, amountSats) => {
            var today = new Date().toISOString().slice(0, 10);
            await store.addDailySpend(pubkey, today, amountSats);
        };
        var getDailySpend = async pubkey => {
            var today = new Date().toISOString().slice(0, 10);
            return await store.getDailySpend(pubkey, today);
        };

        // ── Handle NWC Events ──────────────────────────────────────────
        var handleEvent = async event => {
            if (isDuplicate(event.id)) return;

            var evtAppPubkey = getRecipientFromNostrEvent(event);
            if (!evtAppPubkey || !(evtAppPubkey in nutbits.state.nostr_state.nwc_info)) return;
            var state = nutbits.state.nostr_state.nwc_info[evtAppPubkey];
            if (state.revoked) return; // revoked connections must not process events
            if (event.pubkey !== state['user_pubkey']) return;

            // Check NIP-40 expiration
            var expirationTag = event.tags.find(t => t[0] === 'expiration');
            if (expirationTag) {
                var expiry = Number(expirationTag[1]);
                if (expiry && expiry < Math.floor(Date.now() / 1000)) {
                    log.warn('expired event ignored', { eventId: event.id });
                    return;
                }
            }

            var command;
            try {
                var { plaintext, nip44: isNip44 } = await nwcDecrypt(state['app_privkey'], event.pubkey, event.content);
                clientUsesNip44[event.pubkey] = isNip44;
                state.useNip44 = isNip44; // persist for notifications
                command = JSON.parse(plaintext);
            } catch (e) {
                log.error('decrypt/parse failed', { error: e.message });
                return;
            }
            log.info('NWC command', { method: command.method, eventId: event.id, nip44: clientUsesNip44[event.pubkey] });
            log.debug('NWC command full', command);

            try {
                if (!state.permissions.includes(command.method)) {
                    return await sendNWCResponse(state,
                        nwcError(command.method, 'RESTRICTED', 'not allowed'),
                        event.pubkey, event.id, evtAppPubkey);
                }

                // ── get_info ───────────────────────────────────────────
                if (command.method === 'get_info') {
                    var blockheight = blockCache.height;
                    var blockhash = blockCache.hash;
                    if (Date.now() - blockCache.ts > 120_000) { // cache 2 min
                        try {
                            var bh = await fetch('https://mempool.space/api/blocks/tip/height', { signal: AbortSignal.timeout(5000) });
                            blockheight = Number(await bh.text());
                            var bhr = await fetch(`https://mempool.space/api/block-height/${blockheight}`, { signal: AbortSignal.timeout(5000) });
                            blockhash = await bhr.text();
                            blockCache = { height: blockheight, hash: blockhash, ts: Date.now() };
                        } catch (e) { log.debug('blockheight fetch failed', { error: e.message }); }
                    }
                    // Build response - standard NIP-47 fields + optional service_fee metadata
                    var infoResult = {
                        alias: 'NUTbits',
                        color: '',
                        pubkey: '',
                        network: 'mainnet',
                        block_height: blockheight,
                        block_hash: blockhash,
                        methods: state.permissions,
                        notifications: ['payment_received', 'payment_sent'],
                    };

                    // Optional: advertise service fee policy so clients can display it
                    var connFeePpm = state.service_fee_ppm ?? config.serviceFeePpm;
                    var connFeeBase = state.service_fee_base ?? config.serviceFeeBase;
                    if (connFeePpm || connFeeBase) {
                        infoResult.service_fee = {
                            ppm: connFeePpm || 0,
                            base_msat: (connFeeBase || 0) * 1000,
                            applies_to: 'outgoing',
                        };
                    }

                    return await sendNWCResponse(state, nwcResult(command.method, infoResult),
                        event.pubkey, event.id, evtAppPubkey);
                }

                // ── get_balance ────────────────────────────────────────
                if (command.method === 'get_balance') {
                    // One number, one source. A dedicated connection sees its own
                    // allocation; a shared one sees the pool minus every
                    // allocation. Both have in-flight payments subtracted, so a
                    // client is never told it holds money it has already
                    // committed. This is the same figure pay_invoice reserves
                    // against, which is what keeps the two from disagreeing.
                    var bal = await ledger.balanceFor(evtAppPubkey);
                    return await sendNWCResponse(state,
                        nwcResult(command.method, { balance: bal }),
                        event.pubkey, event.id, evtAppPubkey);
                }

                // ── make_invoice ───────────────────────────────────────
                if (command.method === 'make_invoice') {
                    var params = command.params || {};
                    if (!params.amount || !String(params.amount).endsWith('000')) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'OTHER', 'amount must be in millisats and end in 000'),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    // Normalise before storing: params.amount is client-supplied
                    // and was previously written into tx_history verbatim, so a
                    // string amount corrupted every later arithmetic on it.
                    var amountMsat = Number(params.amount);
                    if (!Number.isSafeInteger(amountMsat)) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'OTHER', 'amount must be a whole number of millisats'),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    var amountSats = Math.floor(amountMsat / 1000);
                    if (amountSats <= 0 || amountSats > 2_100_000_000_000_000) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'OTHER', 'amount out of range'),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    var quote = await nutbits.createInvoice(amountSats);
                    var decoded = bolt11Lib.decode(quote.request);
                    var pmthash = getInvoicePmthash(quote.request);
                    state.tx_history[pmthash] = {
                        quote,
                        quoteMintUrl: quote._mintUrl || mintManager.activeMintUrl,
                        amount: amountMsat,
                        invoice: quote.request,
                        type: 'incoming',
                        description: params.description || '',
                        description_hash: params.description_hash || '',
                        preimage: '',
                        payment_hash: pmthash,
                        fees_paid: 0,
                        created_at: decoded.timestamp,
                        expires_at: decoded.timeExpireDate,
                        settled_at: null,
                        paid: false,
                        metadata: {},
                    };
                    await store.setTx(evtAppPubkey, pmthash, state.tx_history[pmthash]);
                    nutbits.waitForPayment(quote, evtAppPubkey).catch(e =>
                        log.error('waitForPayment failed', { error: e.message, quote: quote.quote })
                    );
                    return await sendNWCResponse(state,
                        nwcResult(command.method, formatTransaction(state.tx_history[pmthash])),
                        event.pubkey, event.id, evtAppPubkey);
                }

                // ── lookup_invoice ─────────────────────────────────────
                if (command.method === 'lookup_invoice') {
                    var params = command.params || {};
                    var invoice = params.invoice || params.bolt11 || null;
                    var pmthash = null;
                    if (invoice) {
                        try { pmthash = getInvoicePmthash(invoice); } catch (e) {}
                    }
                    if (!pmthash && params.payment_hash) pmthash = params.payment_hash;
                    log.debug('lookup_invoice', { hasInvoice: !!invoice, hasPmthash: !!pmthash, paramKeys: Object.keys(params), knownTxs: Object.keys(state.tx_history).length });
                    if (!pmthash || !(pmthash in state.tx_history)) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'NOT_FOUND', 'invoice not found'),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    // Check if incoming invoice has been paid (use originating mint)
                    var tx = state.tx_history[pmthash];
                    if (tx.type === 'incoming' && !tx.settled_at && tx.quote) {
                        if (tx.quoteMintUrl) tx.quote._mintUrl = tx.quoteMintUrl;
                        await nutbits.checkAndMintTokens(tx.quote, evtAppPubkey);
                        tx = state.tx_history[pmthash]; // re-read after potential update
                    }
                    if (tx.err_msg) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'OTHER', tx.err_msg),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    return await sendNWCResponse(state,
                        nwcResult(command.method, formatTransaction(tx)),
                        event.pubkey, event.id, evtAppPubkey);
                }

                // ── list_transactions ──────────────────────────────────
                if (command.method === 'list_transactions') {
                    var params = command.params || {};
                    var txs = Object.values(state.tx_history);
                    if (!params.unpaid) txs = txs.filter(tx => tx.paid);
                    if (params.type === 'incoming') txs = txs.filter(tx => tx.type === 'incoming');
                    if (params.type === 'outgoing') txs = txs.filter(tx => tx.type === 'outgoing');
                    txs.sort((a, b) => b.created_at - a.created_at);
                    if (params.from) txs = txs.filter(tx => tx.created_at >= params.from);
                    if (params.until) txs = txs.filter(tx => tx.created_at <= params.until);
                    if (params.offset) txs = txs.slice(params.offset);
                    var limit = Math.min(Number(params.limit) || 50, 200);
                    txs = txs.slice(0, limit);
                    return await sendNWCResponse(state,
                        nwcResult(command.method, { transactions: txs.map(formatTransaction) }),
                        event.pubkey, event.id, evtAppPubkey);
                }

                // ── pay_invoice ────────────────────────────────────────
                if (command.method === 'pay_invoice') {
                    var params = command.params || {};
                    var invoice = params.invoice || params.bolt11;
                    if (!invoice) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'OTHER', 'missing invoice'),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    var decodedInvoice;
                    try {
                        decodedInvoice = bolt11Lib.decode(invoice);
                    } catch (e) {
                        return await sendNWCResponse(state,
                            nwcError(command.method, 'OTHER', 'cannot decode invoice'),
                            event.pubkey, event.id, evtAppPubkey);
                    }
                    var pmthash = getInvoicePmthash(invoice);
                    var invoice_amt = decodedInvoice.satoshis;

                    // Serialized per (connection, invoice). Two events for the SAME
                    // invoice used to race: both passed the duplicate check below,
                    // both paid, and the loser then wrote its err_msg onto the
                    // winner's record - which getTxState reads before settled_at,
                    // so a successful payment reported itself as failed. Serialized,
                    // the second request simply returns the first one's preimage.
                    return await withInvoiceLock(evtAppPubkey + ':' + pmthash, async () => {
                        // Reject duplicate payment for same invoice
                        if (state.tx_history[pmthash]?.paid) {
                            return await sendNWCResponse(state,
                                nwcResult(command.method, { preimage: state.tx_history[pmthash].preimage, fees_paid: state.tx_history[pmthash].fees_paid || 0 }),
                                event.pubkey, event.id, evtAppPubkey);
                        }

                        // Store tx
                        state.tx_history[pmthash] = {
                            type: 'outgoing',
                            invoice,
                            description: getInvoiceDescription(invoice),
                            description_hash: getInvoiceDeschash(invoice),
                            preimage: '',
                            payment_hash: pmthash,
                            amount: Number(decodedInvoice.millisatoshis),
                            fees_paid: 0,
                            created_at: decodedInvoice.timestamp,
                            expires_at: decodedInvoice.timeExpireDate,
                            settled_at: null,
                            paid: false,
                            metadata: {},
                        };

                        await store.setTx(evtAppPubkey, pmthash, state.tx_history[pmthash]);

                        if (!invoice_amt) {
                            state.tx_history[pmthash].err_msg = 'amountless invoices not supported';
                            await store.updateTx(evtAppPubkey, pmthash, { err_msg: state.tx_history[pmthash].err_msg });
                            return await sendNWCResponse(state,
                                nwcError(command.method, 'NOT_IMPLEMENTED', 'amountless invoices not supported'),
                                event.pubkey, event.id, evtAppPubkey);
                        }

                        // Spend limits - enforce both global AND per-connection limits (stricter wins)
                        var effectiveMaxPayment = config.maxPaymentSats || 0;
                        var connMaxPayment = state.max_payment_sats || 0;
                        if (connMaxPayment && (!effectiveMaxPayment || connMaxPayment < effectiveMaxPayment)) effectiveMaxPayment = connMaxPayment;
                        if (effectiveMaxPayment && invoice_amt > effectiveMaxPayment) {
                            var quotaMsg = `exceeds per-payment limit of ${effectiveMaxPayment} sats`;
                            state.tx_history[pmthash].err_msg = quotaMsg;
                            await store.updateTx(evtAppPubkey, pmthash, { err_msg: quotaMsg });
                            return await sendNWCResponse(state,
                                nwcError(command.method, 'QUOTA_EXCEEDED', quotaMsg),
                                event.pubkey, event.id, evtAppPubkey);
                        }

                        var effectiveDailyLimit = config.dailyLimitSats || 0;
                        var connDailyLimit = state.max_daily_sats || 0;
                        if (connDailyLimit && (!effectiveDailyLimit || connDailyLimit < effectiveDailyLimit)) effectiveDailyLimit = connDailyLimit;
                        if (effectiveDailyLimit && ((await getDailySpend(evtAppPubkey)) + invoice_amt) > effectiveDailyLimit) {
                            var dailyMsg = `exceeds daily limit of ${effectiveDailyLimit} sats`;
                            state.tx_history[pmthash].err_msg = dailyMsg;
                            await store.updateTx(evtAppPubkey, pmthash, { err_msg: dailyMsg });
                            return await sendNWCResponse(state,
                                nwcError(command.method, 'QUOTA_EXCEEDED', dailyMsg),
                                event.pubkey, event.id, evtAppPubkey);
                        }

                        // Service fee (outgoing only - 0 by default)
                        var serviceFee = calcServiceFee(invoice_amt, state);
                        var totalNeededWithFee = invoice_amt + serviceFee;

                        var serviceFeeMsat = serviceFee * 1000;

                        // Commit the funds BEFORE paying, and settle against what was
                        // actually spent once the mint has answered. Reserving up
                        // front is what stops two payments from both passing a check
                        // and both going out; the ledger also decides whether this
                        // connection spends from its own allocation or the shared
                        // pot, applies the fee reserve, and refuses anything already
                        // committed to a payment still in flight.
                        var result;
                        try {
                            result = await ledger.withReservation(evtAppPubkey, totalNeededWithFee * 1000, async committedMsat => {
                                // The service fee never leaves the proof pool, so it is
                                // not part of what the melt itself may cost.
                                var paid = await nutbits.payInvoice(invoice, evtAppPubkey, committedMsat - serviceFeeMsat);
                                return {
                                    settled: paid.success ? true : paid.settled,
                                    spentMsat: paid.success ? (paid.spent_msat || 0) + serviceFeeMsat : 0,
                                    value: paid,
                                };
                            });
                        } catch (e) {
                            if (e.code !== 'INSUFFICIENT_BALANCE') throw e;
                            // Same wording as before, composed from the ledger's
                            // structured fields. 'pool' means the proofs are not
                            // there right now, which is worth telling apart from an
                            // allocation that is genuinely spent.
                            var err_msg = e.scope === 'pool' && state.dedicated
                                ? 'wallet proofs temporarily insufficient — try again shortly'
                                : `insufficient balance (${Math.floor(e.availableMsat / 1000)} sats available, ${totalNeededWithFee} sats needed${serviceFee ? ` incl. ${serviceFee} service fee` : ''})`;
                            state.tx_history[pmthash].err_msg = err_msg;
                            await store.updateTx(evtAppPubkey, pmthash, { err_msg });
                            return await sendNWCResponse(state,
                                nwcError(command.method, 'INSUFFICIENT_BALANCE', err_msg),
                                event.pubkey, event.id, evtAppPubkey);
                        }

                        if (!result.success) {
                            state.tx_history[pmthash].err_msg = result.error;
                            await store.updateTx(evtAppPubkey, pmthash, { err_msg: result.error });
                            return await sendNWCResponse(state,
                                nwcError(command.method, 'PAYMENT_FAILED', result.error),
                                event.pubkey, event.id, evtAppPubkey);
                        }

                        // fees_paid = Lightning routing fees ONLY (from the mint)
                        // service_fee = our operator fee, separate - never mixed
                        var routingFees = result.fees_paid || 0;

                        state.tx_history[pmthash].preimage = result.preimage;
                        state.tx_history[pmthash].settled_at = Math.floor(Date.now() / 1000);
                        state.tx_history[pmthash].paid = true;
                        state.tx_history[pmthash].fees_paid = routingFees;
                        state.tx_history[pmthash].service_fee = serviceFeeMsat;

                        // A dedicated connection's allocation was already debited by
                        // the ledger when the reservation settled. Shared connections
                        // hold no allocation, so only their display cache is refreshed.
                        if (!state.dedicated) {
                            var bal = await nutbits.getBalanceMsat();
                            state.balance = bal;
                            await store.updateConnection(evtAppPubkey, { balance: bal });
                        }

                        await store.updateTx(evtAppPubkey, pmthash, {
                            preimage: result.preimage,
                            settled_at: state.tx_history[pmthash].settled_at,
                            paid: true,
                            fees_paid: routingFees,
                            service_fee: serviceFeeMsat,
                        });
                        await trackSpend(evtAppPubkey, invoice_amt);

                        if (serviceFee > 0) {
                            log.info('service fee collected', { sats: serviceFee, payment_hash: pmthash });
                        }

                        // NIP-47 notification: payment_sent
                        nutbits.sendNotification(evtAppPubkey, 'payment_sent', nutbits.formatTx(state.tx_history[pmthash])).catch(e =>
                            log.debug('payment_sent notification failed', { error: e.message })
                        );

                        // NWC response - fees_paid is routing only, service_fee is additional metadata
                        // Clients that understand service_fee can display the breakdown
                        // Clients that don't will just see the routing fees (standard NIP-47)
                        return await sendNWCResponse(state, nwcResult('pay_invoice', {
                            preimage: result.preimage,
                            fees_paid: routingFees,
                            service_fee: serviceFeeMsat,
                        }), event.pubkey, event.id, evtAppPubkey);
                    });
                }

                // ── Unknown method fallback ───────────────────────────
                return await sendNWCResponse(state,
                    nwcError(command.method, 'NOT_IMPLEMENTED', 'method not supported'),
                    event.pubkey, event.id, evtAppPubkey);

            } catch (e) {
                log.error('handleEvent error', { method: command?.method, error: e.message });
                try {
                    await sendNWCResponse(state,
                        nwcError(command?.method || 'unknown', 'INTERNAL', 'internal error'),
                        event.pubkey, event.id, evtAppPubkey);
                } catch (e2) {
                    log.error('failed to send error response', { error: e2.message });
                }
            }
        };

        // ── Relay Management ───────────────────────────────────────────

        var broadcastEvent = async (event, pubkey) => {
            var sent = 0;
            var relays = nutbits.state.nostr_state.pools[pubkey];
            if (!relays || !Array.isArray(relays)) return 0;
            for (var relay of relays) {
                try {
                    if (relay.connected) { await relay.publish(event); sent++; }
                } catch (e) {
                    log.warn('publish failed', { url: relay.url, error: e.message });
                }
            }
            if (sent === 0) log.error('no connected relays for broadcast');
            return sent;
        };

        var connectRelay = async (relayUrl, pubkey) => {
            var relay = new Relay(relayUrl);
            try {
                await relay.connect({ timeout: 5000 });
                log.info('relay connected', { url: relayUrl });
                relay.subscribe([{
                    kinds: [23194],
                    '#p': [pubkey],
                    since: Math.floor(Date.now() / 1000),
                }], { onevent: handleEvent });
                // Publish NIP-47 info event
                var state = nutbits.state.nostr_state.nwc_info[pubkey];
                var infoEvent = finalizeEvent({
                    kind: 13194,
                    content: state.permissions.join(' '),
                    tags: [['encryption', 'nip44_v2 nip04']],
                    created_at: Math.floor(Date.now() / 1000),
                }, hexToBytes(state['app_privkey']));
                await relay.publish(infoEvent).catch(e => log.warn('info event failed', { error: e.message }));
            } catch (e) {
                log.warn('relay connection failed', { url: relayUrl, error: e.message });
            }
            return relay;
        };

        var startRelayLoop = async pubkey => {
            nutbits.state.nostr_state.pools[pubkey] = [];
            for (var url of myrelays) {
                var relay = await connectRelay(url, pubkey);
                nutbits.state.nostr_state.pools[pubkey].push(relay);
            }
            // Reconnection loop
            (async () => {
                while (true) {
                    try {
                        await wait(5000);
                        var relays = nutbits.state.nostr_state.pools[pubkey];
                        if (!relays) break;
                        for (var i = 0; i < relays.length; i++) {
                            if (!relays[i].connected) {
                                log.info('reconnecting relay', { url: myrelays[i] });
                                relays[i] = await connectRelay(myrelays[i], pubkey);
                            }
                        }
                    } catch (e) {
                        log.error('reconnect error', { error: e.message });
                    }
                }
            })();
        };

        // ── Create or Restore Connection ───────────────────────────────

        if (!app_pubkey) {
            var app_privkey = bytesToHex(generateSecretKey());
            var app_pubkey_new = getPublicKey(hexToBytes(app_privkey));
            var user_secret = bytesToHex(generateSecretKey());
            var user_pubkey = getPublicKey(hexToBytes(user_secret));
            var relayParams = myrelays.map(r => `relay=${encodeURIComponent(r)}`).join('&');
            var lud16 = profile?.lud16 || null;
            var nwc_string = `nostr+walletconnect://${app_pubkey_new}?${relayParams}&secret=${user_secret}`;
            if (lud16) nwc_string += `&lud16=${encodeURIComponent(lud16)}`;

            var record = {
                permissions,
                mymint,
                nwc_string,
                app_privkey,
                app_pubkey: app_pubkey_new,
                user_secret,
                user_pubkey,
                relay: myrelays[0],
                balance: 0,
                tx_history: {},
                lud16,
            };
            // Whitelisted, so a caller can never overwrite the keys or the
            // NWC string by passing them through as profile fields.
            for (var field of CONNECTION_PROFILE_FIELDS) {
                if (profile && profile[field] !== undefined) record[field] = profile[field];
            }

            nutbits.state.nostr_state.nwc_info[app_pubkey_new] = record;
            app_pubkey = app_pubkey_new;
            await store.setConnection(app_pubkey, record);
        }

        // Start relay connection in the background so slow or unreachable
        // relays do not block boot, API startup, or systemd readiness.
        startRelayLoop(app_pubkey).catch(e => {
            log.error('relay loop bootstrap failed', { error: e.message });
        });

        var connected = false;
        if (waitForRelayReady) {
            for (var attempt = 0; attempt < 10; attempt++) {
                var relays = nutbits.state.nostr_state.pools[app_pubkey] || [];
                if (relays.some(r => r.connected)) { connected = true; break; }
                await wait(1000);
            }
        } else {
            var relays = nutbits.state.nostr_state.pools[app_pubkey] || [];
            connected = relays.some(r => r.connected);
        }
        if (connected) log.info('NWC connection ready');
        else log.warn('no relays connected - retrying in background');

        return {
            app_pubkey,
            nwc_string: nutbits.state.nostr_state.nwc_info[app_pubkey]?.nwc_string,
        };
    },
};

// ── Helper ─────────────────────────────────────────────────────────────────

var amountFromQuote = quote => {
    try { return bolt11Lib.decode(quote.request).satoshis; } catch (e) { return 0; }
};

// ── Startup ────────────────────────────────────────────────────────────────

var maskNwcString = str => str ? str.replace(/secret=[a-f0-9]+/, 'secret=****') : '';

// ── Terminal Colors ────────────────────────────────────────────────────────

var c = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    cyan: '\x1b[36m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    magenta: '\x1b[35m',
    white: '\x1b[37m',
    red: '\x1b[31m',
    blue: '\x1b[34m',
};

var stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');

// ── Phase 2: Log Stream with Status Line ────────────────────────────────────
// Reliable approach: logs print normally, status line reprints periodically.
// Works in all terminals, Docker, piped output, etc.

var startedAt = Date.now();
var liveMode = false;
var logLineCount = 0;
var STATUS_INTERVAL = 30; // reprint status bar every N log lines

var fmtUptime = () => {
    var s = Math.floor((Date.now() - startedAt) / 1000);
    var d = Math.floor(s / 86400); s %= 86400;
    var h = Math.floor(s / 3600); s %= 3600;
    var m = Math.floor(s / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${s}s`;
};

var printStatusLine = () => {
    var bal = nutbits.getBalanceSync();
    var mintName = (nutbits.wallet?.getMintInfo?.()?.name || 'unknown').slice(0, 20);
    var mintOk = mintManager.mintHealth.get(mintManager.activeMintUrl)?.healthy !== false;
    var relays = 0, relayTotal = 0;
    for (var pk in nutbits.state.nostr_state.pools) {
        var arr = nutbits.state.nostr_state.pools[pk];
        if (Array.isArray(arr)) { relayTotal = arr.length; relays = arr.filter(r => r.connected).length; }
    }
    var conns = Object.keys(nutbits.state.nostr_state.nwc_info).filter(k => !nutbits.state.nostr_state.nwc_info[k]?.revoked).length;
    var w = Math.min((process.stdout.columns || 80) - 4, 90);

    console.log(`  ${c.dim}${'─'.repeat(w)}${c.reset}`);
    console.log(`  ${c.magenta}${c.bold}NUTbits${c.reset}  ${mintOk ? c.green : c.red}●${c.reset} ${c.white}${mintName}${c.reset}  ${c.dim}|${c.reset}  ${c.yellow}${bal.toLocaleString()} sats${c.reset}  ${c.dim}|${c.reset}  ${relays > 0 ? c.green : c.red}●${c.reset} ${relays}/${relayTotal} relays  ${c.dim}|${c.reset}  ${c.blue}${conns}${c.reset} conn  ${c.dim}|${c.reset}  ${c.dim}up ${fmtUptime()}${c.reset}`);
    console.log(`  ${c.dim}${'─'.repeat(w)}${c.reset}`);
};

var LOG_COLORS = { error: c.red, warn: c.yellow, info: c.blue, debug: c.dim };
var REDACT_LOG = new Set(['stack', 'C', 'secret', 'nwc_string', 'app_privkey', 'user_secret', 'statePassphrase', 'seed', 'invoice', 'bolt11', 'preimage']);

var formatLogLine = (level, msg, data) => {
    var time = new Date().toLocaleTimeString('en-US', { hour12: false });
    var lvl = level.toUpperCase().padEnd(5);
    var clr = LOG_COLORS[level] || c.dim;

    var extra = '';
    if (data && typeof data === 'object') {
        var parts = [];
        for (var [k, v] of Object.entries(data)) {
            if (REDACT_LOG.has(k)) continue;
            var val = typeof v === 'object' ? JSON.stringify(v) : String(v);
            if (val.length > 50) val = val.slice(0, 47) + '...';
            parts.push(`${c.dim}${k}=${c.reset}${val}`);
        }
        if (parts.length > 0) extra = '  ' + parts.join('  ');
    }

    return `  ${c.dim}${time}${c.reset}  ${clr}${lvl}${c.reset}  ${msg}${extra}`;
};

var installLiveLogger = () => {
    liveMode = true;

    // Clear screen and print initial status bar
    process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
    printStatusLine();
    console.log('');

    // Replace log methods to output formatted lines
    for (var lvl of ['error', 'warn', 'info', 'debug']) {
        var levelNum = LOG_LEVELS[lvl];
        log[lvl] = ((level, num) => (msg, data) => {
            if (log._level < num) return;
            console.log(formatLogLine(level, msg, data));
            logLineCount++;
            // Reprint status bar periodically so it stays visible
            if (logLineCount % STATUS_INTERVAL === 0) {
                console.log('');
                printStatusLine();
                console.log('');
            }
        })(lvl, levelNum);
    }

    // Also reprint status bar on a timer (for quiet periods)
    setInterval(() => {
        if (liveMode) {
            console.log('');
            printStatusLine();
            console.log('');
            logLineCount = 0;
        }
    }, 60_000);
};

// ── Boot Spinner ────────────────────────────────────────────────────────────
// Inline spinner for boot steps that take time

var bootSpinner = (label) => {
    var frames = ['●○○', '○●○', '○○●', '○●○'];
    var i = 0;
    var interval;
    var padLabel = label.padEnd(16);

    var start = () => {
        interval = setInterval(() => {
            var frame = frames[i % frames.length].split('').map(ch =>
                ch === '●' ? `${c.magenta}●${c.reset}` : `${c.dim}○${c.reset}`
            ).join('');
            process.stdout.write(`\r  ${frame}  ${c.white}${padLabel}${c.reset}${c.dim}connecting...${c.reset}`);
            i++;
        }, 120);
    };

    var stop = (icon, detail) => {
        clearInterval(interval);
        process.stdout.write(`\r\x1b[2K`);
        console.log(`  ${icon}  ${c.white}${padLabel}${c.reset}${c.dim}${detail}${c.reset}`);
    };

    return { start, stop };
};

// ── Phase 1 helpers ────────────────────────────────────────────────────────

var bootLine = (icon, label, detail) => {
    console.log(`  ${icon}  ${c.white}${label.padEnd(16)}${c.reset}${c.dim}${detail}${c.reset}`);
};

var bootWait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    // ── Pre-flight: passphrase check ─────────────────────────────
    if (!config.statePassphrase) {
        console.log('');
        console.log(`  ${c.red}${c.bold}Missing NUTBITS_STATE_PASSPHRASE${c.reset}`);
        console.log('');
        console.log(`  ${c.white}Set it in your .env file:${c.reset}`);
        console.log('');
        console.log(`    ${c.bold}NUTBITS_STATE_PASSPHRASE=your-strong-passphrase${c.reset}`);
        console.log('');
        console.log(`  ${c.dim}This passphrase encrypts your ecash proofs at rest.${c.reset}`);
        console.log(`  ${c.dim}Choose something strong. You'll need it to decrypt backups.${c.reset}`);
        console.log('');
        process.exit(1);
    }

    if (config.statePassphrase.length < 8) {
        console.log('');
        console.log(`  ${c.yellow}${c.bold}WARNING: Weak passphrase${c.reset}`);
        console.log(`  ${c.dim}NUTBITS_STATE_PASSPHRASE is under 8 characters.${c.reset}`);
        console.log(`  ${c.dim}This encrypts real money - use a strong passphrase.${c.reset}`);
        console.log('');
    }

    // ── Phase 1: Boot Screen ─────────────────────────────────────

    console.log('');
    console.log(`${c.magenta}${c.bold}  _   _ _   _ _____ _     _ _`);
    console.log(` | \\ | | | | |_   _| |   (_) |_ ___`);
    console.log(` |  \\| | | | | | | | |__ | | __/ __|`);
    console.log(` | |\\  | |_| | | | | '_ \\| | |_\\__ \\`);
    console.log(` |_| \\_|\\___/  |_| |_.__/|_|\\__|___/${c.reset}`);
    console.log('');
    console.log(`  ${c.cyan}ecash meets Lightning${c.reset}`);
    console.log(`  ${c.dim}by DoktorShift | inspired by supertestnet/bankify${c.reset}`);
    console.log('');
    console.log(`  ${c.dim}${'─'.repeat(50)}${c.reset}`);
    console.log('');

    // ── Seed (NUT-13) ─────────────────────────────────────────────
    var seedGenerated = false;
    if (!config.seed) {
        config.seed = crypto.randomBytes(32).toString('hex');
        seedGenerated = true;

        // Auto-persist seed to .env so it survives restarts.
        // Without this, systemd/Docker deployments silently generate
        // a new seed every boot, making proof recovery impossible.
        try {
            var envPath = process.cwd() + '/.env';
            if (fs.existsSync(envPath)) {
                var envContent = fs.readFileSync(envPath, 'utf8');
                if (/^#?\s*NUTBITS_SEED=/m.test(envContent)) {
                    envContent = envContent.replace(/^#?\s*NUTBITS_SEED=.*/m, `NUTBITS_SEED=${config.seed}`);
                } else {
                    envContent = envContent.trimEnd() + `\nNUTBITS_SEED=${config.seed}\n`;
                }
                fs.writeFileSync(envPath, envContent, { mode: 0o600 });
            } else {
                fs.appendFileSync(envPath, `NUTBITS_SEED=${config.seed}\n`, { mode: 0o600 });
            }
        } catch (e) {
            // Non-fatal — user will still see the seed in the boot output
        }
    }

    // Fully suppress logs during boot - no console output from log.*
    var savedLogLevel = log._level;
    log._level = -1;

    // Buffer boot warnings to show after the clean checks
    var bootWarnings = [];

    // ── Config validation ─────────────────────────────────────────
    for (var note of configNotes) {
        bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.yellow}${note}${c.reset}`);
    }

    // ── Single instance ───────────────────────────────────────────
    // Before the store opens: two processes on one state backend double-spend.
    instanceLock = createInstanceLock(lockPathFor(config));
    var claimed = instanceLock.acquire();
    if (!claimed.ok) {
        console.log('');
        console.log(`  ${c.red}${c.bold}NUTbits is already running${c.reset}`);
        if (claimed.heldBy) {
            console.log(`  ${c.dim}Another instance (pid ${claimed.heldBy}) holds ${instanceLock.path}${c.reset}`);
        } else {
            console.log(`  ${c.dim}${claimed.error}${c.reset}`);
        }
        console.log('');
        console.log(`  ${c.dim}Two instances sharing one state backend can spend the same${c.reset}`);
        console.log(`  ${c.dim}ecash twice. Stop the other one first: npm run nutbits:stop${c.reset}`);
        console.log(`  ${c.dim}If no instance is running, remove the lock file by hand.${c.reset}`);
        console.log('');
        process.exit(1);
    }
    // Released on every exit path, including the fatal ones further down.
    // 'exit' handlers run synchronously and release() does no async work.
    process.on('exit', () => instanceLock.release());

    // ── Relay URL Validation ─────────────────────────────────────
    for (var relayUrl of config.relays) {
        try {
            var parsed = new URL(relayUrl);
            if (!['ws:', 'wss:'].includes(parsed.protocol)) {
                console.log(`  ${c.red}✗${c.reset}  ${c.white}Relay${c.reset}            ${c.red}invalid protocol: ${relayUrl} (must be ws:// or wss://)${c.reset}`);
                console.log('');
                process.exit(1);
            }
        } catch (e) {
            console.log(`  ${c.red}✗${c.reset}  ${c.white}Relay${c.reset}            ${c.red}invalid URL: ${relayUrl}${c.reset}`);
            console.log('');
            process.exit(1);
        }
    }

    // ── Storage ───────────────────────────────────────────────────
    // Reservations left by a previous process, restored held. Reported below,
    // with the transaction scan, because they are two views of one situation.
    var ledgerRestore = { durable: false, restored: 0, holds: [] };
    try {
        store = await createStore(config, log);
        // The ledger owns every allocation write and must exist before any
        // connection can go live. Its accessors are lazy, so it is safe to
        // build here, before the wallet and the connection cache are loaded.
        ledger = createLedger({
            store,
            config,
            log,
            getConnections: () => nutbits.state.nostr_state.nwc_info,
            listMints: () => mintManager.orderedMints,
        });
        // Read committed funds back BEFORE anything can spend. A payment that
        // was in flight when the last process died returns as a hold, so the
        // pool it was drawn from is not handed out twice while an operator
        // works out what the mint did with it.
        ledgerRestore = await ledger.restore();
        bootLine(`${c.green}●${c.reset}`, 'Storage', `${config.stateBackend}`);
    } catch (e) {
        bootLine(`${c.red}✗${c.reset}`, 'Storage', `failed: ${e.message}`);
        console.log('');
        process.exit(1);
    }
    await bootWait(80);

    // ── Wallets ───────────────────────────────────────────────────
    try {
        await nutbits.initWallet();
        await nutbits.refreshBalance();
        var mintInfo = nutbits.wallet?.getMintInfo?.();
        bootLine(`${c.green}●${c.reset}`, 'Mint', `${mintInfo?.name || 'unknown'} (${mintInfo?.version || '?'})`);
        bootLine(`${c.yellow}●${c.reset}`, 'Balance', `${nutbits.getBalanceSync().toLocaleString()} sats`);
    } catch (e) {
        bootLine(`${c.red}✗${c.reset}`, 'Mint', `all mints unreachable`);
        console.log('');
        console.log(`  ${c.red}Cannot start without at least one healthy mint.${c.reset}`);
        console.log(`  ${c.dim}Check NUTBITS_MINT_URLS in your .env file.${c.reset}`);
        console.log('');
        process.exit(1);
    }
    await bootWait(80);

    // ── Proof recovery (NUT-09) ───────────────────────────────────
    if (config.seed) {
        for (var url of mintManager.orderedMints) {
            var existingProofs = await store.getProofs(url);
            if (existingProofs.length === 0) {
                var restored = await nutbits.restoreFromSeed(url);
                if (restored.length > 0) bootWarnings.push(`  ${c.green}●${c.reset}  Recovered ${restored.length} proofs from seed (${url.replace(/^https?:\/\//, '').split('/')[0]})`);
            }
        }
    }

    // ── Seed status ───────────────────────────────────────────────
    bootLine(
        seedGenerated ? `${c.yellow}●${c.reset}` : `${c.green}●${c.reset}`,
        'Seed',
        seedGenerated ? 'generated (auto-saved to .env)' : 'configured'
    );
    await bootWait(80);

    // ── NWC connections + relays (with spinner - these take time) ─
    var allConnections = nutbits.state.nostr_state.nwc_info;
    var pubkeys = Object.entries(allConnections)
        .filter(([pk, info]) => isRestorableNwcConnection(pk, info))
        .map(([pk]) => pk);
    var skippedConnections = Object.keys(allConnections).length - pubkeys.length;
    var nwcString = null;
    var connSp = bootSpinner('Connections');
    connSp.start();
    if (pubkeys.length > 0) {
        for (var pk of pubkeys) {
            var info = allConnections[pk];
            await nutbits.createNWCconnection(info.mymint, info.permissions, config.relays, pk, false);
        }
        connSp.stop(`${c.green}●${c.reset}`, `${pubkeys.length} restored`);
    } else {
        // Do not block boot on first relay readiness.
        // A slow or unreachable relay should not prevent the API and GUI
        // from starting on a VPS or under systemd.
        // A first-run connection is dedicated like every other, and starts empty.
        nwcString = (await nutbits.createNWCconnection(
            mintManager.activeMintUrl, undefined, config.relays, undefined, false,
            { dedicated: true, dedicated_balance_msat: 0, created_at: Math.floor(Date.now() / 1000) }
        )).nwc_string;
        connSp.stop(`${c.green}●${c.reset}`, `1 created (see NWC string below)`);
    }

    // ── Interrupted payments ──────────────────────────────────────
    // TWO SIGNALS, ONE SITUATION - reported together so a single interrupted
    // payment is not counted twice.
    //
    //   1. The ledger's reservation, restored above and held. This is the one
    //      that matters: it keeps the funds committed and it names an id an
    //      operator can resolve. It covers CLI/GUI payments too, whose
    //      transaction record is only written after the melt returns.
    //   2. The transaction record, written BEFORE the melt, so an outgoing
    //      payment that is neither paid nor failed is one whose outcome we
    //      never learned. It carries the payment hash - the thing you actually
    //      ask the mint about - which the reservation does not.
    //
    // Neither can be matched to the other: the reservation record carries no
    // payment hash. That is deliberate - the ledger's contract is about
    // amounts, not about which invoice - so rather than guess at a pairing,
    // both are reported as one item with both facets. Each then stops
    // repeating on its own terms: the transaction is stamped once and never
    // reported again, the hold persists until an operator resolves it, so by
    // the next boot only the unresolved half is still speaking up.
    var restoredHolds = ledgerRestore.holds || [];
    var interrupted = [];
    for (var connPk in nutbits.state.nostr_state.nwc_info) {
        var txs = nutbits.state.nostr_state.nwc_info[connPk]?.tx_history || {};
        for (var txHash in txs) {
            var tx = txs[txHash];
            if (tx && tx.type === 'outgoing' && !tx.paid && !tx.err_msg) {
                interrupted.push({
                    pubkey: connPk,
                    hash: txHash,
                    sats: Math.floor((Number(tx.amount) || 0) / 1000),
                });
            }
        }
    }
    if (interrupted.length > 0 || restoredHolds.length > 0) {
        log.error('RECONCILE: payments with no recorded outcome', {
            held_reservations: restoredHolds.length,
            held_sats: restoredHolds.reduce((sum, h) => sum + h.sats, 0),
            unrecorded_transactions: interrupted.length,
            holds: restoredHolds.slice(0, 20).map(h => ({
                id: h.id,
                connection: h.pubkey ? h.pubkey.slice(0, 8) + '...' : 'shared',
                sats: h.sats,
            })),
            payments: interrupted.slice(0, 20).map(p => ({
                connection: p.pubkey.slice(0, 8) + '...',
                payment_hash: p.hash.slice(0, 12) + '...',
                sats: p.sats,
            })),
        });

        // One line, both numbers, because the same payment usually appears in
        // both. The hold is what the operator acts on, so it leads.
        var reconcileParts = [];
        if (restoredHolds.length > 0) {
            reconcileParts.push(`${restoredHolds.length} payment${restoredHolds.length === 1 ? '' : 's'} still committed from a previous run`);
        }
        if (interrupted.length > 0) {
            reconcileParts.push(`${interrupted.length} transaction${interrupted.length === 1 ? '' : 's'} with no recorded outcome`);
        }
        var reconcileHint = restoredHolds.length > 0 && interrupted.length > 0
            ? ' - likely the same payments seen from both sides. Check the mint, then resolve each hold'
            : (restoredHolds.length > 0 ? ' - check the mint, then resolve each hold' : ' - check the mint');
        bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.yellow}${reconcileParts.join(', ')}${reconcileHint} (details in logs)${c.reset}`);

        // Stamp the transactions so this reports each payment once rather than
        // on every boot forever. `paid` is untouched: if one did settle at the
        // mint the record stays unpaid, which is what makes it worth
        // reconciling. The holds are NOT stamped - they are meant to keep
        // reporting until resolved, because they are still holding funds.
        for (var flagged of interrupted) {
            var record = nutbits.state.nostr_state.nwc_info[flagged.pubkey]?.tx_history?.[flagged.hash];
            if (record) record.err_msg = 'outcome unknown - interrupted before it was recorded';
            await store.updateTx(flagged.pubkey, flagged.hash, {
                err_msg: 'outcome unknown - interrupted before it was recorded',
            }).catch(() => {});
        }
    }

    // A backend that cannot persist reservations is a fund-safety gap, not a
    // detail: it is the state this release exists to remove.
    if (!ledgerRestore.durable) {
        bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.yellow}This storage backend cannot persist payment reservations - a crash mid-payment will forget committed funds${c.reset}`);
    } else if (ledgerRestore.error) {
        bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.yellow}Could not read persisted reservations - committed funds may be unaccounted for (details in logs)${c.reset}`);
    }

    // ── Relays - check status after connections established ───────
    // Give relays a moment to connect (they connect async during createNWCconnection)
    var relayCount = 0;
    var relayTotal = config.relays.length;
    var pools = nutbits.state.nostr_state.pools;

    // Quick check if already connected
    for (var rpk in pools) { if (Array.isArray(pools[rpk])) relayCount = pools[rpk].filter(r => r.connected).length; }

    if (relayCount === 0 && relayTotal > 0) {
        // Not connected yet - show spinner while waiting up to 8 seconds
        var relaySp = bootSpinner('Relays');
        relaySp.start();
        for (var attempt = 0; attempt < 16; attempt++) {
            await bootWait(500);
            relayCount = 0;
            for (var rpk2 in pools) { if (Array.isArray(pools[rpk2])) relayCount = pools[rpk2].filter(r => r.connected).length; }
            if (relayCount > 0) break;
        }
        relaySp.stop(
            relayCount > 0 ? `${c.green}●${c.reset}` : `${c.yellow}●${c.reset}`,
            relayCount > 0 ? `${relayCount}/${relayTotal} connected` : `0/${relayTotal} - retrying in background`
        );
    } else {
        bootLine(
            relayCount > 0 ? `${c.green}●${c.reset}` : `${c.yellow}●${c.reset}`,
            'Relays',
            relayCount > 0 ? `${relayCount}/${relayTotal} connected` : `0/${relayTotal} - retrying in background`
        );
    }
    if (relayCount === 0) {
        for (var rUrl of config.relays) bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.dim}${rUrl} not reachable${c.reset}`);
    }
    if (skippedConnections > 0) {
        bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.dim}Skipped ${skippedConnections} internal/invalid saved connection${skippedConnections === 1 ? '' : 's'} during restore${c.reset}`);
    }
    await bootWait(80);

    // ── NUTs ──────────────────────────────────────────────────────
    var caps = mintManager.mintCaps.get(mintManager.activeMintUrl) || {};
    var nutBadges = ['00','01','02','03','04','05','06','07','08'].map(n => `${c.green}${n}${c.reset}`);
    for (var [n, k] of [['09','nut09'],['12','nut12'],['13',true],['15','nut15'],['17','nut17'],['20','nut20']]) {
        var supported = k === true || caps[k];
        nutBadges.push(supported ? `${c.green}${n}${c.reset}` : `${c.dim}${n}${c.reset}`);
    }
    bootLine(`${c.cyan}●${c.reset}`, 'NUTs', nutBadges.join(' '));
    await bootWait(80);

    // ── Management API ───────────────────────────────────────────
    if (config.apiEnabled) {
        try {
            await startApiServer({
                nutbits,
                store,
                ledger,
                mintManager,
                config,
                log,
                startedAt,
                seedFromEnv: !!process.env.NUTBITS_SEED,
                createWalletForMint,
                detectMintCaps,
            });
            bootLine(`${c.green}●${c.reset}`, 'API', `listening on ${config.apiSocket || '~/.nutbits/nutbits.sock'}`);
        } catch (e) {
            bootLine(`${c.yellow}●${c.reset}`, 'API', `failed to start: ${e.message}`);
        }
    } else {
        bootLine(`${c.dim}●${c.reset}`, 'API', `disabled`);
    }
    await bootWait(80);

    // ── Failover ──────────────────────────────────────────────────
    if (mintManager.orderedMints.length > 1) {
        bootLine(`${c.green}●${c.reset}`, 'Failover', `${mintManager.orderedMints.length} mints configured`);
    }

    // ── Limits ────────────────────────────────────────────────────
    if (config.maxPaymentSats || config.dailyLimitSats) {
        var limitParts = [];
        if (config.maxPaymentSats) limitParts.push(`${config.maxPaymentSats.toLocaleString()} sats/payment`);
        if (config.dailyLimitSats) limitParts.push(`${config.dailyLimitSats.toLocaleString()} sats/day`);
        bootLine(`${c.cyan}●${c.reset}`, 'Limits', limitParts.join('  '));
    }

    // ── Service fees ──────────────────────────────────────────────
    if (config.serviceFeePpm || config.serviceFeeBase) {
        var feePct = (config.serviceFeePpm / 10000).toFixed(2);
        var feeDesc = `${feePct}%`;
        if (config.serviceFeeBase) feeDesc += ` + ${config.serviceFeeBase} sat base`;
        bootLine(`${c.yellow}●${c.reset}`, 'Service fee', feeDesc);
    }

    // ── Mint MOTD ─────────────────────────────────────────────────
    var mintMotd = nutbits.wallet?.getMintInfo?.()?.motd;
    if (mintMotd && mintMotd !== 'Message to users') {
        bootWarnings.push(`  ${c.yellow}!${c.reset}  ${c.yellow}Mint notice: "${mintMotd}"${c.reset}`);
    }

    // ── Show boot warnings ────────────────────────────────────────
    if (bootWarnings.length > 0) {
        console.log('');
        for (var w of bootWarnings) console.log(w);
    }

    // ── Seed notice ─────────────────────────────────────────────────
    if (seedGenerated) {
        console.log('');
        console.log(`  ${c.dim}${'─'.repeat(50)}${c.reset}`);
        console.log('');
        console.log(`  ${c.yellow}${c.bold}NEW SEED GENERATED & SAVED TO .env${c.reset}`);
        console.log(`  ${c.dim}Back it up from your .env file. It recovers your funds.${c.reset}`);
    }

    // ── NWC string (first run - ready to use immediately) ─────────
    if (nwcString) {
        console.log('');
        console.log(`  ${c.dim}${'─'.repeat(50)}${c.reset}`);
        console.log('');
        console.log(`  ${c.magenta}${c.bold}YOUR NWC CONNECTION STRING${c.reset}`);
        console.log(`  ${c.white}NUTbits created a default connection so you're ready to go.${c.reset}`);
        console.log(`  ${c.dim}Paste this into LNbits, Alby, BuhoGO, or any NWC-compatible app:${c.reset}`);
        console.log('');
        var lineW = Math.min(72, (process.stdout.columns || 80) - 6);
        for (var i = 0; i < nwcString.length; i += lineW) {
            console.log(`  ${c.bold}${nwcString.slice(i, i + lineW)}${c.reset}`);
        }
        console.log('');
        console.log(`  ${c.yellow}${c.bold}Copy this now${c.reset} ${c.dim}— it won't be shown again on startup.${c.reset}`);
        console.log(`  ${c.dim}You can always retrieve it later: ${c.white}nutbits export connections${c.reset}`);
    }

    // ── Background tasks ──────────────────────────────────────────
    setInterval(() => { store.saveAll().catch(() => {}); }, 60_000);

    if (mintManager.orderedMints.length > 1) {
        setInterval(async () => {
            for (var hcUrl of mintManager.orderedMints) await checkMintHealth(hcUrl);
            var activeIdx = mintManager.orderedMints.indexOf(mintManager.activeMintUrl);
            for (var i = 0; i < activeIdx; i++) {
                var health = mintManager.mintHealth.get(mintManager.orderedMints[i]);
                if (health?.healthy) {
                    var oldMint = mintManager.activeMintUrl;
                    var recoveredMint = mintManager.orderedMints[i];
                    try { var w = mintManager.wallets.get(recoveredMint); if (w) await w.loadMint(); }
                    catch (e) { log.debug('RECOVERY: loadMint failed', { mint: recoveredMint }); continue; }
                    mintManager.activeMintUrl = recoveredMint;
                    await store.setActiveMintUrl(recoveredMint);
                    await store.setMintInfo(recoveredMint, { lastHealthy: Date.now() });
                    await nutbits.refreshBalance();
                    log.warn('RECOVERY: switched to higher-priority mint', { from: oldMint, to: recoveredMint });
                    break;
                }
            }
        }, config.healthCheckInterval);
    }

    // ── Ready - wait for user to press Enter ──────────────────────
    console.log('');
    console.log(`  ${c.dim}${'─'.repeat(50)}${c.reset}`);
    console.log('');
    console.log(`  ${c.green}${c.bold}NUTbits is running.${c.reset}`);
    console.log('');
    console.log(`  ${c.white}Press ${c.bold}Enter${c.reset}${c.white} to switch to log view${c.reset}  ${c.dim}· Ctrl+C to stop${c.reset}`);

    // Wait for Enter - boot screen stays visible until user is ready
    if (process.stdin.isTTY) {
        await new Promise(resolve => {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.setEncoding('utf8');
            var onKey = key => {
                if (key === '\r' || key === '\n') {
                    process.stdin.removeListener('data', onKey);
                    process.stdin.setRawMode(false);
                    resolve();
                }
                if (key === '\x03') { // Ctrl+C
                    process.stdin.removeListener('data', onKey);
                    process.stdin.setRawMode(false);
                    shutdown();
                }
            };
            process.stdin.on('data', onKey);
        });
    } else {
        // Non-TTY (Docker, piped) - go straight to logs
        await bootWait(500);
    }

    // Restore log level
    log._level = savedLogLevel;
    for (var cfgNote of configNotes) log.warn('CONFIG: ' + cfgNote);

    // Enter live mode: clear screen, status bar + formatted log stream
    installLiveLogger();
})();

// ── Graceful Shutdown ──────────────────────────────────────────────────────

var shutdown = async () => {
    if (liveMode) {
        // Exit live mode cleanly: move below status bar, reset scroll region
        process.stdout.write('\x1b[?25h'); // show cursor
        console.log('');
        console.log(`  ${c.dim}NUTbits shutting down...${c.reset}`);
    } else {
        log.info('shutting down...');
    }
    if (store) await store.close().catch(() => {});
    for (var pk in nutbits.state.nostr_state.pools) {
        var relays = nutbits.state.nostr_state.pools[pk];
        if (Array.isArray(relays)) relays.forEach(r => { try { r.close(); } catch (e) {} });
    }
    process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', e => {
    log.error('uncaughtException', { error: e.message, stack: e.stack });
    if (store) store.saveAll().catch(() => {});
});
process.on('unhandledRejection', reason => {
    log.error('unhandledRejection', { reason: String(reason) });
});

export default nutbits;
