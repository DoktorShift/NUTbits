// ── Version ────────────────────────────────────────────────────────────────
// One source of truth: package.json.
//
// There were three copies before this, and they had already drifted: the CLI
// answered `--version` with 0.7.0 while package.json said 0.8.0, and the API's
// `version` field was a hardcoded fallback for a config value nothing ever set.
// A version that lies is worse than no version, because it is the first thing
// anyone reports in a bug.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

var packageJsonPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

export var VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version || 'unknown';
    } catch (e) {
        // Never fatal: a missing package.json must not stop a wallet booting.
        return 'unknown';
    }
})();
