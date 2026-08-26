// ── Configuration Validation ───────────────────────────────────────────────
//
// Every setting comes from the environment and none of it used to be checked.
// A typo did not fail loudly - it changed how money is handled:
//
//   NUTBITS_FEE_RESERVE_PCT=abc  →  NaN, and `NaN - needed < 0` is false, so
//                                   every fee-reserve check silently passed
//   NUTBITS_MAX_PAYMENT_SATS=abc →  NaN, and `NaN || 0` is 0, which means
//                                   "no limit" - the cap silently disappeared
//   NUTBITS_FEE_RESERVE_PCT=100  →  a ratio of 1, which refuses every payment
//                                   as insufficient regardless of balance
//
// Values are corrected to a safe default rather than refused, so a bad .env
// cannot strand a running wallet - but it is never silent. The returned notes
// go on the boot screen.

// 0 means "no limit" for the caps, so a NaN quietly removing one is exactly
// the failure this exists to catch.
var NON_NEGATIVE_INTEGERS = ['maxPaymentSats', 'dailyLimitSats', 'serviceFeePpm', 'serviceFeeBase'];

// Timings that must be positive, with the default to fall back to.
var POSITIVE_NUMBERS = {
    maxRetries: 60,
    checkInterval: 20,
    fetchTimeout: 15000,
    mintTimeout: 60000,
    meltPollBudget: 30000,
    healthCheckInterval: 60000,
    failoverCooldown: 10000,
};

// Matches the 0-50 range the runtime config API already enforces on this field.
var FEE_RESERVE_MAX = 0.5;
var FEE_RESERVE_DEFAULT = 0.01;

/**
 * Validate and correct a config object in place.
 * @param {object} config
 * @returns {string[]} human-readable notes, empty when everything was sound
 */
export function validateConfig(config) {
    var notes = [];

    var pct = Number(config.feeReservePct);
    if (!Number.isFinite(pct) || pct < 0 || pct > FEE_RESERVE_MAX) {
        notes.push(`fee reserve is invalid (${config.feeReservePct}) - using ${FEE_RESERVE_DEFAULT * 100}%`);
        config.feeReservePct = FEE_RESERVE_DEFAULT;
    }

    for (var key of NON_NEGATIVE_INTEGERS) {
        var value = Number(config[key]);
        if (!Number.isFinite(value) || value < 0) {
            notes.push(`${key} is invalid (${config[key]}) - treating as 0`);
            config[key] = 0;
        } else {
            config[key] = Math.floor(value);
        }
    }

    for (var timing in POSITIVE_NUMBERS) {
        var t = Number(config[timing]);
        if (!Number.isFinite(t) || t <= 0) {
            notes.push(`${timing} is invalid (${config[timing]}) - using ${POSITIVE_NUMBERS[timing]}`);
            config[timing] = POSITIVE_NUMBERS[timing];
        }
    }

    return notes;
}
