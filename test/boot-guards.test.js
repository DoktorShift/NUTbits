// ── Boot guard tests ───────────────────────────────────────────────────────
// The single-instance lock and the config validator both run once, at boot,
// on the path where getting it wrong costs money. They are tested here rather
// than left to be exercised only in production.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createInstanceLock, lockPathFor } from '../lib/instance-lock.js';
import { validateConfig } from '../lib/config-validate.js';

// ── Single-instance lock ───────────────────────────────────────────────────

describe('single-instance lock', () => {
    var tmpLock = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nutbits-lock-')), 'state.enc.lock');

    test('the first process takes the lock, the second is refused', () => {
        var file = tmpLock();
        var first = createInstanceLock(file, { pid: 1001, isAlive: () => true });
        var second = createInstanceLock(file, { pid: 1002, isAlive: () => true });

        assert.equal(first.acquire().ok, true);
        var refused = second.acquire();
        assert.equal(refused.ok, false);
        assert.equal(refused.heldBy, 1001, 'the caller is told which process holds it');
    });

    test('a stale lock from a dead process is taken over', () => {
        var file = tmpLock();
        createInstanceLock(file, { pid: 1001, isAlive: () => true }).acquire();

        // 1001 is gone; 1002 starts up.
        var successor = createInstanceLock(file, { pid: 1002, isAlive: pid => pid !== 1001 });
        assert.equal(successor.acquire().ok, true);
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, 1002);
    });

    test('a process that still exists under another user counts as running', () => {
        var file = tmpLock();
        createInstanceLock(file, { pid: 1001, isAlive: () => true }).acquire();

        // isAlive returns true for EPERM as well as success - the process is
        // there, we just cannot signal it.
        var blocked = createInstanceLock(file, { pid: 1002, isAlive: () => true }).acquire();
        assert.equal(blocked.ok, false);
    });

    test('an unreadable lock file is treated as stale', () => {
        var file = tmpLock();
        fs.writeFileSync(file, 'not json at all');
        assert.equal(createInstanceLock(file, { pid: 1002, isAlive: () => true }).acquire().ok, true);
    });

    test('re-acquiring our own lock succeeds instead of deadlocking', () => {
        var file = tmpLock();
        var lock = createInstanceLock(file, { pid: 1001, isAlive: () => true });
        assert.equal(lock.acquire().ok, true);
        assert.equal(lock.acquire().ok, true);
    });

    test('release only removes our own lock', () => {
        var file = tmpLock();
        createInstanceLock(file, { pid: 1001, isAlive: () => true }).acquire();

        // A late shutdown from a process that no longer holds it must not
        // delete the successor's lock.
        createInstanceLock(file, { pid: 9999, isAlive: () => true }).release();
        assert.equal(fs.existsSync(file), true);

        createInstanceLock(file, { pid: 1001, isAlive: () => true }).release();
        assert.equal(fs.existsSync(file), false);
    });

    test('the lock sits beside the data the backend actually uses', () => {
        assert.equal(lockPathFor({ stateBackend: 'file', stateFile: '/d/nutbits_state.enc' }), '/d/nutbits_state.enc.lock');
        assert.equal(lockPathFor({ stateBackend: 'sqlite', stateFile: '/d/nutbits_state.enc' }), '/d/nutbits_state.db.lock');
        assert.equal(lockPathFor({ stateBackend: 'sqlite', stateFile: '/d/s.enc', sqlitePath: '/other/x.db' }), '/other/x.db.lock');
        assert.equal(lockPathFor({ stateBackend: 'mysql', stateFile: '/d/s.enc' }), '/d/s.enc.lock');
    });
});

// ── Config validation ──────────────────────────────────────────────────────

describe('config validation', () => {
    var sound = () => ({
        feeReservePct: 0.01,
        maxPaymentSats: 0, dailyLimitSats: 0, serviceFeePpm: 0, serviceFeeBase: 0,
        maxRetries: 60, checkInterval: 20, fetchTimeout: 15000, mintTimeout: 60000,
        meltPollBudget: 30000, healthCheckInterval: 60000, failoverCooldown: 10000,
    });

    test('a sound config is left alone and reports nothing', () => {
        var config = sound();
        assert.deepEqual(validateConfig(config), []);
        assert.deepEqual(config, sound());
    });

    test('a non-numeric fee reserve is corrected, not silently disabled', () => {
        // NUTBITS_FEE_RESERVE_PCT=abc used to yield NaN, and `NaN - needed < 0`
        // is false - so every fee-reserve check passed.
        var config = { ...sound(), feeReservePct: NaN };
        var notes = validateConfig(config);
        assert.equal(config.feeReservePct, 0.01);
        assert.match(notes[0], /fee reserve is invalid/);
    });

    test('a fee reserve of 100% is corrected instead of refusing every payment', () => {
        var config = { ...sound(), feeReservePct: 1 };
        assert.equal(validateConfig(config).length, 1);
        assert.equal(config.feeReservePct, 0.01);
    });

    test('a negative fee reserve cannot authorise overspend', () => {
        var config = { ...sound(), feeReservePct: -1 };
        validateConfig(config);
        assert.equal(config.feeReservePct, 0.01);
    });

    test('a non-numeric limit is reported rather than becoming "no limit"', () => {
        // `NaN || 0` is 0, and 0 means unlimited - so a typo removed the cap.
        var config = { ...sound(), maxPaymentSats: NaN, dailyLimitSats: NaN };
        var notes = validateConfig(config);
        assert.equal(config.maxPaymentSats, 0);
        assert.equal(config.dailyLimitSats, 0);
        assert.equal(notes.length, 2, 'both are called out');
    });

    test('fractional limits are floored, negatives refused', () => {
        var config = { ...sound(), maxPaymentSats: 100.9, serviceFeePpm: -5 };
        validateConfig(config);
        assert.equal(config.maxPaymentSats, 100);
        assert.equal(config.serviceFeePpm, 0);
    });

    test('a zero or negative timing falls back to its default', () => {
        var config = { ...sound(), checkInterval: 0, healthCheckInterval: -1, maxRetries: NaN, mintTimeout: 0, meltPollBudget: 0 };
        var notes = validateConfig(config);
        assert.equal(config.checkInterval, 20);
        assert.equal(config.healthCheckInterval, 60000);
        assert.equal(config.maxRetries, 60);
        assert.equal(config.mintTimeout, 60000, 'a zero mint timeout would mean every payment times out instantly');
        assert.equal(config.meltPollBudget, 30000, 'a zero budget would leave every ambiguous melt unresolved');
        assert.equal(notes.length, 5);
    });

    test('0 is a valid fee reserve and stays 0', () => {
        var config = { ...sound(), feeReservePct: 0 };
        assert.deepEqual(validateConfig(config), []);
        assert.equal(config.feeReservePct, 0);
    });
});
