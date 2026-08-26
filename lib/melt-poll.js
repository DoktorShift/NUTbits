// ── Melt Quote Polling (NUT-05) ────────────────────────────────────────────
//
// A melt that neither clearly succeeded nor clearly failed used to be the end
// of the story: the ledger held the funds until an operator checked the mint by
// hand, and on some of those paths the proofs were ALSO handed back to the
// store even though the mint may already have spent them. That overstates the
// balance, and the payment it later breaks fails for a reason nobody can trace
// back to here.
//
// The mint knows the answer. A melt quote outlives the melt request that used
// it, and NUT-05 keeps it addressable: its `state` is the mint's own account of
// what happened. PAID and UNPAID are terminal - the mint will not change its
// mind - while PENDING means the payment is still moving. So instead of
// guessing, ask.
//
// BOUNDED, because the per-mint payment lock is held across this. An unbounded
// wait here would block every other payment on that mint, which is the failure
// `withMintTimeout` exists to prevent - so the loop spends a fixed budget and
// then gives up, and giving up is still a hold rather than a wrong answer.
//
// This lives outside nutbits.js because that module starts the bridge on
// import: the logic that decides whether ecash comes back has to be testable
// without a mint and without a daemon.

import { MeltQuoteState } from '@cashu/cashu-ts';

// Time between polls. Not configurable: the budget is the number an operator
// has a reason to change, and a tighter interval only hammers a mint that has
// already said it is busy.
export var MELT_POLL_INTERVAL_MS = 2000;

var sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Ask the mint what happened to a melt quote, until it says something terminal
 * or the budget runs out.
 *
 * `check(remainingMs)` performs ONE read of the quote and resolves to a NUT-05
 * melt quote response. It is handed what is left of the budget so the caller
 * can bound each call by it - the loop itself never waits past the deadline.
 *
 * @param {object} options
 * @param {(remainingMs: number) => Promise<object>} options.check
 * @param {number} options.budgetMs      total wall-clock time to spend
 * @param {number} [options.intervalMs]  gap between polls
 * @param {() => number} [options.now]   injectable clock (tests)
 * @param {(ms: number) => Promise} [options.sleep]
 * @returns {Promise<{state: string|null, quote: object|null, polls: number, error: string|null}>}
 *   `state` is the last state the mint reported, or null when no poll ever
 *   produced one. That null is the load-bearing distinction: a state STRING is
 *   information - even PENDING, which means the melt is live at the mint and
 *   its proofs must not be restored - whereas null means we learned nothing and
 *   the caller must fall back to what it would have done without asking.
 */
export var pollMeltQuote = async options => {
    var opts = options || {};
    var check = opts.check;
    var budgetMs = Number(opts.budgetMs);
    var intervalMs = Number(opts.intervalMs);
    // A non-positive interval would spin against the mint for the whole budget.
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) intervalMs = MELT_POLL_INTERVAL_MS;
    var now = typeof opts.now === 'function' ? opts.now : Date.now;
    var sleep = typeof opts.sleep === 'function' ? opts.sleep : sleepFor;

    var result = { state: null, quote: null, polls: 0, error: null };
    if (typeof check !== 'function') {
        result.error = 'no melt quote checker supplied';
        return result;
    }
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
        result.error = `melt poll budget is not a usable number (${opts.budgetMs})`;
        return result;
    }

    var deadline = now() + budgetMs;
    for (;;) {
        var remaining = deadline - now();
        if (remaining <= 0) break;
        result.polls++;
        try {
            var quote = await check(remaining);
            var state = quote && typeof quote.state === 'string' && quote.state ? quote.state : null;
            if (state) {
                result.state = state;
                result.quote = quote;
                // The mint answered, so a failure recorded from an earlier
                // attempt no longer describes what we know.
                result.error = null;
                if (state === MeltQuoteState.PAID || state === MeltQuoteState.UNPAID) return result;
            } else {
                result.error = 'mint returned a melt quote with no state';
            }
        } catch (e) {
            // A failed poll is not an answer, so it must not overwrite one:
            // `state` is left alone and only the reason is recorded.
            result.error = e && e.message ? e.message : String(e);
        }
        var left = deadline - now();
        if (left <= 0) break;
        await sleep(Math.min(intervalMs, left));
    }
    return result;
};

/**
 * Turn a poll result into the two decisions the payment path has to make.
 *
 * `restore` is the dangerous one. Proofs go back into the store ONLY when
 * nothing was spent - either the mint said UNPAID, or we never reached it and
 * the caller's own path had reason to believe the melt never left. Restoring
 * ecash the mint has already spent inflates the balance, and the ledger's
 * matching hold only offsets that until an operator clears it.
 *
 * @param {{state: string|null}} pollResult   from `pollMeltQuote`
 * @param {boolean} fallbackRestore  what this caller would have done unasked
 * @returns {{settled: true|false|null, restore: boolean}}
 */
export var meltOutcomeFromPoll = (pollResult, fallbackRestore) => {
    var state = pollResult && typeof pollResult.state === 'string' ? pollResult.state : null;
    if (state === MeltQuoteState.PAID) return { settled: true, restore: false };
    // UNPAID is trustworthy because of the order NUT-05 defines: a melt request
    // moves the quote to PENDING before the payment is attempted, and it only
    // returns to UNPAID once the mint has released the inputs. So UNPAID means
    // the proofs are spendable again, and leaving them out of the store would
    // destroy ecash that is still good.
    if (state === MeltQuoteState.UNPAID) return { settled: false, restore: true };
    // PENDING, or a state string this version does not know: either way the
    // mint has the proofs and the melt is in flight, so the funds stay
    // committed and nothing is handed back.
    if (state) return { settled: null, restore: false };
    return { settled: null, restore: !!fallbackRestore };
};
