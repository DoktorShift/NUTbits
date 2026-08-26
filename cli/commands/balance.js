import { c } from '../colors.js';
import { table, sats, heading, print, jsonOut } from '../render.js';

export async function run(client, args) {
    var d = await client.get('/api/v1/balance');
    if (args?.json) return jsonOut(d);

    var headers = ['Mint', 'Proofs', 'Sats', 'Status'];
    var rows = d.mints.map(m => [
        `${c.dim}${m.url}${c.reset}`,
        `${c.muted}${m.proofs}${c.reset}`,
        sats(m.sats),
        m.active ? `${c.dot.ok} active` : m.healthy ? `${c.dot.warn} standby` : `${c.dot.err} down`,
    ]);

    print(heading('Balance'));
    print(table(headers, rows, { alignRight: [1, 2] }));
    // The pool total is not what the operator can send: dedicated connections
    // claim a slice of it, and payments in flight hold another. Stay silent
    // when both are zero so a wallet without dedicated connections looks
    // exactly as it did before.
    var allocated = d.allocated_sats || 0;
    var reserved = d.reserved_sats || 0;
    var spendable = d.spendable_sats ?? Math.max(0, (d.total_sats || 0) - allocated - reserved);

    print(`\n  ${c.dim}${'─'.repeat(60)}${c.reset}`);
    print(`  ${'Total'.padEnd(46)}${sats(d.total_sats)}`);
    if (allocated > 0) print(`  ${c.muted}${'Allocated to connections'.padEnd(46)}${c.reset}${sats(allocated, { color: c.muted })}`);
    if (reserved > 0) print(`  ${c.muted}${'Reserved for payments in flight'.padEnd(46)}${c.reset}${sats(reserved, { color: c.muted })}`);
    if (allocated > 0 || reserved > 0) print(`  ${'Spendable'.padEnd(46)}${sats(spendable, { color: c.green })}`);
    print('');
}
