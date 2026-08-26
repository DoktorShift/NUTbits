// ── Melt quote polling tests ───────────────────────────────────────────────
// This is the code that decides whether ecash comes back into the store after
// a melt that did not answer cleanly. Getting it wrong either invents money
// (restoring proofs the mint already spent) or destroys it (dropping proofs
// the mint never touched), and neither shows up until a much later payment
// fails for an unrelated-looking reason. So it is tested here, with a fake
// clock and a fake mint - no timers, no network, no daemon.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { pollMeltQuote, meltOutcomeFromPoll, MELT_POLL_INTERVAL_MS } from '../lib/melt-poll.js';

// A clock the test drives. `sleep` advances it instead of waiting, so a budget
// of 30 seconds costs nothing and a loop that fails to terminate hangs the test
// rather than passing quietly.
var fakeClock = (start = 1_000_000) => {
    var t = start;
    return {
        now: () => t,
        sleep: async ms => { t += ms; },
        advance: ms => { t += ms; },
        elapsed: () => t - start,
    };
};

// A mint that answers with the given states in order, repeating the last one.
// Each answer costs `cost` ms of the clock.
var mintAnswering = (clock, states, cost = 10) => {
    var calls = [];
    var i = 0;
    return {
        calls,
        check: async remainingMs => {
            calls.push(remainingMs);
            clock.advance(cost);
            var next = states[Math.min(i, states.length - 1)];
            i++;
            if (next instanceof Error) throw next;
            return next;
        },
    };
};

var paid = { state: 'PAID', payment_preimage: 'deadbeef', amount: 100, fee_reserve: 2 };
var unpaid = { state: 'UNPAID', payment_preimage: null, amount: 100, fee_reserve: 2 };
var pending = { state: 'PENDING', payment_preimage: null, amount: 100, fee_reserve: 2 };

// ── Terminal answers ───────────────────────────────────────────────────────

describe('melt quote polling: terminal answers', () => {
    test('PAID stops immediately and hands back the quote', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [paid]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 30000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'PAID');
        assert.equal(result.quote.payment_preimage, 'deadbeef', 'the preimage the payment needs comes from the quote');
        assert.equal(result.polls, 1, 'PAID is terminal - the mint will not change its mind');
        assert.equal(result.error, null);
    });

    test('UNPAID stops immediately', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [unpaid]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 30000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'UNPAID');
        assert.equal(result.polls, 1);
    });

    test('PENDING is waited out, and a later PAID is picked up', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [pending, pending, paid]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 30000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'PAID');
        assert.equal(result.polls, 3);
    });
});

// ── Running out of budget ──────────────────────────────────────────────────

describe('melt quote polling: bounded', () => {
    test('a mint stuck on PENDING is given up on, and PENDING is the answer', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [pending]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'PENDING', 'PENDING is information: the melt is live at the mint');
        assert.ok(clock.elapsed() <= 10000, `spent ${clock.elapsed()}ms of a 10000ms budget`);
        assert.ok(result.polls > 1 && result.polls < 10, `polled ${result.polls} times`);
    });

    test('the budget bounds the loop even when every call is slow', async () => {
        var clock = fakeClock();
        // Each read burns most of the budget on its own.
        var mint = mintAnswering(clock, [pending], 4000);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'PENDING');
        assert.ok(clock.elapsed() <= 10000, `spent ${clock.elapsed()}ms of a 10000ms budget`);
    });

    test('each call is told what is left, and it only shrinks', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [pending]);

        await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(mint.calls[0], 10000, 'the first call may use the whole budget');
        for (var i = 1; i < mint.calls.length; i++) {
            assert.ok(mint.calls[i] < mint.calls[i - 1], 'the remaining budget shrinks');
            assert.ok(mint.calls[i] > 0, 'a call is never started with nothing left');
        }
    });

    test('the default interval applies when none is given, and a bad one cannot spin', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [pending], 0);

        var result = await pollMeltQuote({
            check: mint.check, budgetMs: 10 * MELT_POLL_INTERVAL_MS, intervalMs: 0,
            now: clock.now, sleep: clock.sleep,
        });

        // A zero interval would poll until the budget ran out one microtask at
        // a time, hammering a mint that already said it was busy.
        assert.equal(result.polls, 10);
    });
});

// ── No answer at all ───────────────────────────────────────────────────────

describe('melt quote polling: no answer', () => {
    test('a mint that only throws leaves the state unknown, with the reason', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [new Error('melt quote check timed out after 5000ms')]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, null, 'null means "we learned nothing", not "nothing happened"');
        assert.equal(result.quote, null);
        assert.match(result.error, /timed out/);
        assert.ok(result.polls > 1, 'a failed read is retried while the budget lasts');
    });

    test('a state learned once survives later failures', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [pending, new Error('connection reset')]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'PENDING', 'a failed poll is not an answer and must not erase one');
        assert.match(result.error, /connection reset/);
    });

    test('an answer clears a failure recorded before it', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [new Error('connection reset'), paid]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, 'PAID');
        assert.equal(result.error, null);
    });

    test('a response with no usable state counts as no answer', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [{ amount: 100 }, null, { state: '' }]);

        var result = await pollMeltQuote({ check: mint.check, budgetMs: 10000, now: clock.now, sleep: clock.sleep });

        assert.equal(result.state, null);
        assert.match(result.error, /no state/);
    });

    test('an unusable budget returns at once rather than polling forever', async () => {
        var clock = fakeClock();
        var mint = mintAnswering(clock, [paid]);

        for (var budget of [0, -1, NaN, undefined, 'soon']) {
            var result = await pollMeltQuote({ check: mint.check, budgetMs: budget, now: clock.now, sleep: clock.sleep });
            assert.equal(result.state, null, `budget ${String(budget)}`);
            assert.equal(result.polls, 0, 'the mint is not called at all');
            assert.match(result.error, /budget is not a usable number/);
        }
    });

    test('a missing checker is reported instead of throwing', async () => {
        var result = await pollMeltQuote({ budgetMs: 10000 });
        assert.equal(result.state, null);
        assert.match(result.error, /no melt quote checker/);
    });
});

// ── The decision ───────────────────────────────────────────────────────────
//
// `restore` is the field that moves money. It must be true only when nothing
// was spent.

describe('melt outcome from a poll', () => {
    test('PAID settles and never restores', () => {
        assert.deepEqual(meltOutcomeFromPoll({ state: 'PAID' }, true), { settled: true, restore: false });
        assert.deepEqual(meltOutcomeFromPoll({ state: 'PAID' }, false), { settled: true, restore: false });
    });

    test('UNPAID releases the funds and restores the proofs', () => {
        // The mint says the proofs were never spent, so keeping them out of the
        // store would destroy ecash that is still good.
        assert.deepEqual(meltOutcomeFromPoll({ state: 'UNPAID' }, false), { settled: false, restore: true });
    });

    test('PENDING holds the funds and restores nothing', () => {
        // The melt is live at the mint. Handing the proofs back here is the
        // hazard: the balance would count ecash the mint is about to spend.
        assert.deepEqual(meltOutcomeFromPoll({ state: 'PENDING' }, true), { settled: null, restore: false });
    });

    test('a state this version does not know is treated like PENDING', () => {
        assert.deepEqual(meltOutcomeFromPoll({ state: 'REFUNDED' }, true), { settled: null, restore: false });
    });

    test('no answer falls back to what the caller would have done', () => {
        // Only here does the caller's own knowledge decide - a melt that may
        // never have been sent restores, a melt known to be in flight does not.
        assert.deepEqual(meltOutcomeFromPoll({ state: null }, true), { settled: null, restore: true });
        assert.deepEqual(meltOutcomeFromPoll({ state: null }, false), { settled: null, restore: false });
        assert.deepEqual(meltOutcomeFromPoll(null, true), { settled: null, restore: true });
        assert.deepEqual(meltOutcomeFromPoll(undefined, false), { settled: null, restore: false });
    });

    test('the settled field is exactly what the ledger switches on', () => {
        // ledger.withReservation: true → settle, false → release, anything else
        // → hold. A truthy-but-not-true value would settle a payment that never
        // happened, so the three cases are asserted by identity.
        assert.equal(meltOutcomeFromPoll({ state: 'PAID' }, false).settled, true);
        assert.equal(meltOutcomeFromPoll({ state: 'UNPAID' }, false).settled, false);
        assert.equal(meltOutcomeFromPoll({ state: 'PENDING' }, false).settled, null);
    });
});
