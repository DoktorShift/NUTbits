import { c } from '../colors.js';
import { box, kv, sats, uptime, print, jsonOut } from '../render.js';

export async function run(client, args) {
    var d = await client.get('/api/v1/status');
    if (args?.json) return jsonOut(d);

    var nutList = '';
    if (d.nuts) {
        var all = ['00','01','02','03','04','05','06','07','08','09','12','13','15','17','20'];
        nutList = all.map(n => {
            var supported = Number(n) <= 8 ? true : d.nuts[`nut${n}`];
            return supported ? `${c.green}${n}${c.reset}` : `${c.dim}${n}${c.reset}`;
        }).join(' ');
    }

    // Total balance is the whole pool; spendable is what the operator may
    // actually send once dedicated allocations and payments in flight are
    // taken out. Only say so when they differ - otherwise it is noise.
    var allocated = d.allocated_sats || 0;
    var reserved = d.reserved_sats || 0;
    var spendable = d.spendable_sats ?? Math.max(0, (d.balance_sats || 0) - allocated - reserved);
    var balanceLine = sats(d.balance_sats);
    if (allocated > 0 || reserved > 0) balanceLine += `  ${c.dim}(${spendable.toLocaleString()} spendable)${c.reset}`;

    var lines = [
        `${c.green}${c.bold}NUTbits is running${c.reset}`,
        '',
        kv('Mint', `${c.bold}${d.mint.name}${c.reset}`),
        kv('', `${c.dim}${d.mint.url}${c.reset}`),
        kv('Version', d.mint.version),
        kv('Balance', balanceLine),
        kv('Storage', d.storage),
        kv('Relays', `${d.relays.connected}/${d.relays.total} connected`),
        kv('Seed', d.seed_configured ? `${c.dot.ok} configured` : `${c.dot.err} not set`),
        kv('Connections', `${d.connections_count} active`),
        '',
        kv('NUTs', (nutList || `${c.dim}(none)${c.reset}`) + `  ${c.dim}(green = supported)${c.reset}`),
    ];

    if (allocated > 0) lines.push(kv('Allocated', `${c.muted}${allocated.toLocaleString()} sats to dedicated connections${c.reset}`));

    // A held payment is one the mint never confirmed either way. Its funds stay
    // committed on purpose, and only an operator who has checked the mint can
    // say which way it went - so this must be visible, not just logged.
    var held = d.payments_held || 0;
    if (held > 0) {
        lines.push(kv('Held', `${c.red}${c.bold}${held} payment${held === 1 ? '' : 's'} awaiting reconciliation${c.reset}`));
        lines.push(kv('', `${c.dim}Check the mint, then GET /api/v1/ledger${c.reset}`));
    }
    if (d.mint.motd) lines.push('', kv('MOTD', `${c.yellow}"${d.mint.motd}"${c.reset}`));
    if (d.limits.max_payment_sats) lines.push(kv('Limit', `${d.limits.max_payment_sats.toLocaleString()} sats/payment`));
    if (d.limits.daily_limit_sats) lines.push(kv('Limit', `${d.limits.daily_limit_sats.toLocaleString()} sats/day`));

    print('');
    print(box(lines, { title: `${c.purple}${c.bold}NUTbits${c.reset} ${c.dim}v${d.version}${c.reset}                          ${c.muted}uptime: ${uptime(d.uptime_ms)}${c.reset}` }));
    print('');
}
