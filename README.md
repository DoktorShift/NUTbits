<p align="center">
  <img src="assets/headers/hero.svg" alt="NUTbits - Cashu ecash to NWC bridge" width="100%">
</p>

## What is NUTbits?

NUTbits is an NWC wallet service that translates between **Cashu Mint** (NUTs) and **Nostr Wallet Connect** (NIP-47). It connects to a Cashu mint, manages ecash tokens automatically, and exposes a full NWC server, so any NWC-compatible app can send and receive Lightning payments through the mint.

Use case: plug the NWC string into **LNbits** as a funding source, and your ecash mint powers the entire [LNbits](https://github.com/lnbits/lnbits) instance with [60+ Extensions](https://extensions.lnbits.com).

Inspired by [supertestnet/bankify](https://github.com/supertestnet/bankify). Built on [@cashu/cashu-ts](https://www.npmjs.com/package/@cashu/cashu-ts) and [nostr-core](https://www.npmjs.com/package/nostr-core).

## Quick Start

See **[INSTALL.md](docs/INSTALL.md)** for local setup (bare metal, Docker, LNbits). Deploying to a **VPS**? See **[DEPLOY.md](docs/DEPLOY.md)** or the quick **[LAZYDEPLOY.md](docs/LAZYDEPLOY.md)**.

```bash
git clone https://github.com/DoktorShift/nutbits.git && cd nutbits
npm install && cp .env.example .env
# Edit .env - set NUTBITS_MINT_URL and NUTBITS_STATE_PASSPHRASE
npm start
```

NUTbits has three main parts:

- the **service** (`npm start`) that handles NWC traffic
- the **management console** (`nutbits`) with CLI and TUI modes
- the **web GUI** in `gui/`, served by `npm run gui`

The service usually runs in one terminal or in the background. The console and GUI connect to the same local API, so you can manage the same NUTbits instance from terminal or browser.

All connections are **dedicated by default** - each gets its own isolated balance starting at 0 sats. You fund them explicitly. This means every app only has access to what you put in, never your full wallet. If you need full wallet access for your own trusted apps, you can opt into shared balance during connection setup.

External apps can connect via **deep link** - one tap, no copy-paste. See [Deeplink Integration](#deeplink-integration) below.

## Running Modes

Run these commands from the repository root, where `package.json` lives.

### Pick One

```bash
npm start                        # backend only, in your terminal
npm run nutbits                  # backend + GUI, in the background
npm run service:mac              # macOS 24/7 backend + GUI service
npm run service:linux            # Linux 24/7 backend + GUI services
```

That is the simplest mental model:

- use `npm start` when you want the normal terminal experience
- use `npm run nutbits` when you want the web GUI too
- use `npm run service:mac` when you want backend + GUI to keep running 24/7
- use `npm run service:linux` when you want both backend and GUI kept running under systemd

If you want the backend to run 24/7 under your operating system's service manager, see **[SERVICE.md](docs/SERVICE.md)**.

### Local NUTbits Commands

```bash
npm run nutbits                  # backend + GUI in the background
npm run nutbits:interactive      # GUI in background, backend in your terminal
npm run nutbits:stop             # stop backend + GUI
npm run nutbits:restart          # restart NUTbits mode
npm run nutbits:update           # update, rebuild GUI, restart background NUTbits
```

These helper scripts live in `scripts/`. In background mode, logs go to `logs/nutbits.log` and `logs/gui.log`.

## Configuration

All settings in `.env` (see `.env.example`):

### Required

| Variable | Default | Description |
|---|---|---|
| `NUTBITS_MINT_URL` | `https://mint.minibits.cash/Bitcoin` | Cashu mint URL ([find mints](https://bitcoinmints.com)) |
| `NUTBITS_STATE_PASSPHRASE` | _(required)_ | Passphrase to encrypt state at rest |

### Wallet & Recovery

| Variable | Default | Description |
|---|---|---|
| `NUTBITS_SEED` | _(auto-generated)_ | Deterministic wallet seed for proof recovery. Auto-saved to `.env` on first run. Back up your `.env` or copy the seed to a password manager. |
| `NUTBITS_MINT_URLS` | _(optional)_ | Comma-separated mint URLs for multi-mint failover (first = primary). When set, overrides `NUTBITS_MINT_URL`. |
| `NUTBITS_RELAYS` | `wss://relay.getalby.com/v1,wss://relay.8333.space` | Comma-separated Nostr relays for NWC |
| `NUTBITS_STATE_BACKEND` | `file` | Storage backend: `file`, `sqlite`, or `mysql` |
| `NUTBITS_STATE_FILE` | `./nutbits_state.enc` | Path to encrypted state file (file backend) |
| `NUTBITS_SQLITE_PATH` | `./nutbits_state.db` | SQLite database path (sqlite backend) |
| `NUTBITS_MYSQL_URL` | _(optional)_ | MySQL connection URL (mysql backend) |

### Spending Limits

| Variable | Default | Description |
|---|---|---|
| `NUTBITS_MAX_PAYMENT_SATS` | `0` | Max sats per payment (0 = no limit) |
| `NUTBITS_DAILY_LIMIT_SATS` | `0` | Max sats per day (0 = no limit) |
| `NUTBITS_FEE_RESERVE_PCT` | `1` | Percentage reserved for Lightning routing fees |

### Service Fees

| Variable | Default | Description |
|---|---|---|
| `NUTBITS_SERVICE_FEE_PPM` | `0` | Fee in parts per million on outgoing payments (0 = disabled) |
| `NUTBITS_SERVICE_FEE_BASE` | `0` | Flat base fee in sats per outgoing payment (0 = disabled) |

### Network & Timing

| Variable | Default | Description |
|---|---|---|
| `NUTBITS_HEALTH_CHECK_INTERVAL_MS` | `60000` | Mint health check interval |
| `NUTBITS_FAILOVER_COOLDOWN_MS` | `10000` | Cooldown before retrying a failed mint |
| `NUTBITS_INVOICE_CHECK_MAX_RETRIES` | `60` | Max retries for pending invoice checks |
| `NUTBITS_INVOICE_CHECK_INTERVAL_SECS` | `20` | Seconds between pending invoice checks |
| `NUTBITS_FETCH_TIMEOUT_MS` | `15000` | Timeout for mint API requests |
| `NUTBITS_MINT_TIMEOUT_MS` | `60000` | Give up on a single mint call after this long. Without it, one unresponsive mint blocks every payment to it |
| `NUTBITS_MELT_POLL_BUDGET_MS` | `30000` | How long to ask the mint what happened to a payment whose outcome is unclear, before leaving it for reconciliation |

### Management API

| Variable | Default | Description |
|---|---|---|
| `NUTBITS_API_ENABLED` | `true` | Set to `false` to disable the management API, CLI, and GUI |
| `NUTBITS_API_PORT` | _(optional)_ | HTTP port for the API (leave empty for Unix socket only) |
| `NUTBITS_API_SOCKET` | _(auto)_ | Unix socket path (default: `~/.nutbits/nutbits.sock`) |
| `NUTBITS_API_TOKEN` | _(auto)_ | Bearer token for API access (auto-generated on start) |
| `NUTBITS_LOG_LEVEL` | `info` | `error`, `warn`, `info`, or `debug` |

> **Storage:** See **[DATABASE.md](docs/DATABASE.md)** for backend comparison, setup, and migration.
> **Backups:** See **[BACKUP.md](docs/BACKUP.md)** for backup and recovery procedures.
> **Service fees:** See **[CLI.md](docs/CLI.md#service-fees)** for fee configuration, per-connection overrides, and revenue tracking.

Encryption: NIP-44 (preferred) with NIP-04 fallback, auto-detected per client.

## Supported Cashu NUTs

![NUT-00](https://img.shields.io/badge/NUT--00-Cryptography-blue) ![NUT-01](https://img.shields.io/badge/NUT--01-Mint%20Public%20Keys-blue) ![NUT-02](https://img.shields.io/badge/NUT--02-Keysets-blue) ![NUT-03](https://img.shields.io/badge/NUT--03-Swap-blue) ![NUT-04](https://img.shields.io/badge/NUT--04-Mint%20(BOLT11)-green) ![NUT-05](https://img.shields.io/badge/NUT--05-Melt%20(BOLT11)-green) ![NUT-06](https://img.shields.io/badge/NUT--06-Mint%20Info-blue) ![NUT-07](https://img.shields.io/badge/NUT--07-Proof%20State-blue) ![NUT-08](https://img.shields.io/badge/NUT--08-Fee%20Return-blue) ![NUT-09](https://img.shields.io/badge/NUT--09-Restore-orange) ![NUT-12](https://img.shields.io/badge/NUT--12-DLEQ-orange) ![NUT-13](https://img.shields.io/badge/NUT--13-Deterministic-orange) ![NUT-17](https://img.shields.io/badge/NUT--17-WebSocket-orange)

| NUT | Name | Status | Used For |
|-----|------|--------|----------|
| [NUT-00](https://github.com/cashubtc/nuts/blob/main/00.md) | Cryptography & Models | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Proof structure, keyset IDs |
| [NUT-01](https://github.com/cashubtc/nuts/blob/main/01.md) | Mint Public Keys | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Key fetching via `loadMint()` |
| [NUT-02](https://github.com/cashubtc/nuts/blob/main/02.md) | Keysets | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Keyset management, fee calculation |
| [NUT-03](https://github.com/cashubtc/nuts/blob/main/03.md) | Swap | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Proof selection via `wallet.send()` |
| [NUT-04](https://github.com/cashubtc/nuts/blob/main/04.md) | Mint (BOLT11) | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Receiving: `make_invoice` |
| [NUT-05](https://github.com/cashubtc/nuts/blob/main/05.md) | Melt (BOLT11) | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Sending: `pay_invoice` |
| [NUT-06](https://github.com/cashubtc/nuts/blob/main/06.md) | Mint Info | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Feature detection, capability gating |
| [NUT-07](https://github.com/cashubtc/nuts/blob/main/07.md) | Proof State Check | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Verify proofs on mint recovery |
| [NUT-08](https://github.com/cashubtc/nuts/blob/main/08.md) | Lightning Fee Return | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Change proofs from overpaid fees |
| [NUT-09](https://github.com/cashubtc/nuts/blob/main/09.md) | Signature Restore | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Recover proofs from seed after data loss |
| [NUT-12](https://github.com/cashubtc/nuts/blob/main/12.md) | DLEQ Proofs | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Verify mint signatures, anti-counterfeit |
| [NUT-13](https://github.com/cashubtc/nuts/blob/main/13.md) | Deterministic Secrets | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Seed-based proof generation for recovery |
| [NUT-17](https://github.com/cashubtc/nuts/blob/main/17.md) | WebSocket Subscriptions | ![supported](https://img.shields.io/badge/-supported-brightgreen) | Instant invoice settlement (replaces polling) |

## Supported Nostr NIPs

![NIP-04](https://img.shields.io/badge/NIP--04-Encryption-purple) ![NIP-44](https://img.shields.io/badge/NIP--44-Encryption%20v2-purple) ![NIP-47](https://img.shields.io/badge/NIP--47-Wallet%20Connect-purple) ![NIP-40](https://img.shields.io/badge/NIP--40-Expiration-purple)

| NIP | Name | Used For |
|-----|------|----------|
| [NIP-04](https://github.com/nostr-protocol/nips/blob/master/04.md) | Encrypted DMs | Legacy encryption fallback |
| [NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md) | Expiration Tag | Ignoring expired NWC requests |
| [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md) | Versioned Encryption | Preferred encryption (auto-detected) |
| [NIP-47](https://github.com/nostr-protocol/nips/blob/master/47.md) | Nostr Wallet Connect | Core protocol for all wallet operations |

## Supported NWC Methods (NIP-47)

**Wallet operations:**
- `get_info` - wallet metadata, capabilities, encryption support
- `get_balance` - current balance in millisats
- `make_invoice` - create a Lightning invoice (NUT-4 mint)
- `pay_invoice` - pay a Lightning invoice (NUT-5 melt)
- `lookup_invoice` - check invoice status by payment hash
- `list_transactions` - transaction history with filtering

**Notifications (push):**
- `payment_received` - sent when an incoming invoice settles
- `payment_sent` - sent when an outgoing payment completes

**Lightning Address support:**
Each NWC connection can optionally carry a Lightning Address (lud16). Apps that understand this parameter can use it for receiving payments. The address is included in the NWC connection string as `&lud16=user@domain.com` and is validated via LUD-16 resolution on create and edit.

**Optional NIP-47 extensions** (non-breaking, clients can ignore or honor):
- `get_info` response includes `service_fee` object when fees are enabled (ppm, base, applies_to)
- `pay_invoice` response includes `service_fee` field (msats) separate from `fees_paid` (routing)

## How It Works

<img src="assets/Inline_Explaining/flow.svg" alt="LNbits -> NWC -> NUTbits -> Cashu NUTs -> Mint -> Lightning -> Network" width="100%">

1. NUTbits generates a keypair and creates an NWC connection string
2. It subscribes to NWC request events (kind 23194) on configured Nostr relays
3. When a command arrives, it translates to Cashu operations via `@cashu/cashu-ts`:
   - `pay_invoice` -> wallet melts ecash to pay the Lightning invoice (NUT-5). Optional service fee deducted if configured.
   - `make_invoice` -> wallet requests a mint quote; upon payment, mints new ecash (NUT-4). No fees on incoming.
4. Responses are sent back as NWC events (kind 23195)

State (keys, ecash proofs, transaction history) is encrypted with AES-256-GCM and persisted to disk.

For a plain-language deep dive, see **[HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)**.

## Management Console

NUTbits includes a CLI and interactive TUI to manage the daemon **while it's running**. Open a second terminal and use `nutbits` to control connections, check balances, pay invoices, and monitor activity, all without restarting the service.

First, register the CLI command (once):

```bash
npm link
```

Then:

```bash
nutbits                    # interactive TUI dashboard
nutbits balance            # check balance across mints
nutbits connections        # list NWC connections
nutbits connect            # create new connection (guided wizard)
nutbits fund               # fund a dedicated connection
nutbits withdraw           # withdraw from a dedicated connection
nutbits revoke <label>     # revoke a connection
nutbits pay <invoice>      # pay a Lightning invoice
nutbits receive <amount>   # create an invoice
nutbits history            # transaction history
nutbits fees               # view/manage service fees
nutbits mints              # mint status and health
nutbits relays             # relay connection status
nutbits logs               # recent log output
nutbits watch              # live activity monitor
nutbits config             # view runtime configuration
```

Create multiple NWC connections with scoped permissions and spending limits; one for LNbits with full access, another for a POS with pay-only and a daily cap. Revoke any connection without affecting the others.

> Don't want to `npm link`? Use `npm run cli` or `node bin/nutbits.js` instead.

See **[CLI.md](docs/CLI.md)** for the full command reference and **[CONSOLE.md](docs/CONSOLE.md)** for TUI usage.

> Set `NUTBITS_API_ENABLED=false` in `.env` to disable the management API entirely.

## Web GUI

NUTbits ships with a browser-based GUI in `gui/`. It talks to the same local management API as the CLI and TUI, so all three interfaces stay in sync.

- Default local URL: `http://127.0.0.1:8080`
- Backend API default: `http://127.0.0.1:3338`
- The GUI can bootstrap the local API token automatically when the backend is running on loopback

### GUI Pages

| Page | What it does |
|------|-------------|
| **Dashboard** | Live overview: balance, connections, relays, uptime, mint health, recent transactions |
| **Connections** | Create, view, export, and revoke NWC connections. Card and list views. QR codes for NWC strings. |
| **History** | Transaction history with volume chart, type/connection filters, and CSV/JSON export |
| **Pay** | Pay a Lightning invoice or LNURL/Lightning Address from the GUI |
| **Receive** | Create a Lightning invoice with QR code |
| **Mints** | Active mint details, multi-mint management, failover priority, NUT capability matrix |
| **Relays** | Nostr relay status, add/remove relays |
| **NUTs** | Detailed NUT protocol support for each mint |
| **Fees** | Service fee earnings dashboard with 7-day chart and per-connection breakdown |
| **Settings** | All configuration in one place: wallet, network, limits, fees, API, advanced |
| **Logs** | Live log viewer with level filtering, search, and auto-refresh |

## Deeplink Integration

External apps can connect to NUTbits in one tap via deep link - no QR codes, no copy-paste. The app opens a URL, a dedicated connection is created automatically, and the NWC string goes back via callback. The user stays in their app the entire time.

Every deeplink connection is **dedicated** - own balance starting at 0 sats, funded by the user. External apps can never access the full wallet.

The deeplink endpoint (`/connect`) is served by the API server directly - **no GUI needed**. It works in headless mode with a self-contained HTML5 connection page.

```
https://<nutbits-host>/connect?appname=MyApp&callback=myapp://nwc-connected
```

App developers: see **[NWC-DEEPLINK-INTEGRATION.md](docs/NWC-DEEPLINK-INTEGRATION.md)** for the full protocol spec.

Want to add your app to the NUTbits deeplink registry? See **[DEEPLINK-APPS.md](docs/DEEPLINK-APPS.md)**.

## Security

- Dedicated connections by default (isolated balance, external apps never touch the main wallet)
- Allocation ledger: funds are committed before a payment and settled after, so concurrent payments cannot overspend an allocation or reach into the shared pool
- Unknown payment outcomes resolved against the mint (NUT-05), and never guessed: if the mint will not say, the sats stay committed and are reported for reconciliation
- Atomic NUT-13 counter reservation, so two operations can never derive the same blinded message
- Single-instance guard: a second process on the same state backend is refused at boot
- Encrypted state persistence (AES-256-GCM + scrypt, N=65536)
- Event deduplication across relays (prevents double-payments)
- Per-payment and daily spend limits (global + per-connection)
- Per-connection service fee scoping
- NWC string masked in logs
- State file permissions restricted to owner (0600)
- Atomic state writes (crash-safe)
- Graceful shutdown with state save
- Seed-based proof recovery (NUT-09, NUT-13)
- DLEQ proof verification (NUT-12)

All wallet data (ecash proofs, NWC keys, transaction history) is stored in an encrypted state file. **Read [BACKUP.md](docs/BACKUP.md) for backup, recovery, and encryption details** - this is critical if you're running NUTbits with real funds.

## Multi-Mint Failover

NUTbits supports optional multi-mint failover for higher reliability. Configure multiple mints and NUTbits will automatically switch to the next one if the active mint goes down. Your NWC connection string stays the same.

```bash
# In .env - first mint is primary, rest are fallbacks
NUTBITS_MINT_URLS=https://your-primary-mint.com,https://your-backup-mint.com
```

<img src="assets/Inline_Explaining/failover-5-panels.svg" alt="Multi-Mint Failover: Normal -> Failover -> Recovery" width="100%">

- On startup, NUTbits tries mints in order until one responds
- If the active mint goes down, it automatically fails over to the next healthy mint
- A background health check runs every 60s. When the primary mint recovers, NUTbits switches back
- In-flight invoices are checked against the mint that created them, even during failover
- **Your NWC connection string stays the same throughout**

### Trade-offs

Ecash proofs are cryptographically bound to the mint that issued them. Proofs from Mint A cannot be spent through Mint B. This means:

- **On failover**, your spendable balance is whatever was pre-funded on the new active mint. Proofs on the old mint are not lost; they become spendable again when that mint recovers.
- **In-flight invoices** (created but not yet paid) are tied to their originating mint. They will still resolve when that mint comes back online.
- **When a mint recovers**, NUTbits automatically switches back and the full balance on that mint is available again.

### For self-hosted / personal use

These trade-offs are minimal if you run your own mints. Pre-fund both mints, and failover is seamless. Recovery is automatic.

### For multi-user servers

Be aware that switching mints can temporarily affect users trying to pay out, since the spendable balance depends on which mint is active. If you run NUTbits as a funding source for others, consider whether the failover behavior fits your use case before enabling it in production.

## Documentation

| Document | Description |
|----------|-------------|
| [HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | Plain-language guide; what NUTbits does and why |
| [CONSOLE.md](docs/CONSOLE.md) | How to use the TUI, CLI, and GUI day-to-day |
| [CLI.md](docs/CLI.md) | Full command reference - flags, scripting, connections |
| [INSTALL.md](docs/INSTALL.md) | Local setup - bare metal, Docker, LNbits |
| [DEPLOY.md](docs/DEPLOY.md) | VPS deployment with HTTPS (Caddy / nginx) |
| [SERVICE.md](docs/SERVICE.md) | 24/7 service setup (backend + GUI) with launchd and systemd |
| [DATABASE.md](docs/DATABASE.md) | Storage backends - file, SQLite, MySQL |
| [BACKUP.md](docs/BACKUP.md) | Backup, recovery, and encryption details |
| [STATE.md](docs/STATE.md) | Deep dive into the encrypted state file |
| [NWC-DEEPLINK-INTEGRATION.md](docs/NWC-DEEPLINK-INTEGRATION.md) | Deeplink protocol spec for app developers |
| [DEEPLINK-APPS.md](docs/DEEPLINK-APPS.md) | Add your app to the NUTbits deeplink registry |
| [AGENTS.md](docs/AGENTS.md) | Agent/developer reference for building on NUTbits |

## Trust Model

Ecash is custodial. The mint holds the funds. Standard risks apply: the mint can steal, get shut down, or get hacked. Only use mints you trust, and only with amounts you can afford to lose.

NUTbits operators can optionally enable a service fee on outgoing payments. This fee is transparent - advertised in the NWC `get_info` response and reported separately in every `pay_invoice` response. Receiving payments is always free. By default, no fees are charged.

## Related Projects

- [Cashu](https://cashu.space) - Ecash protocol for Bitcoin
- [LNbits](https://lnbits.com) - Lightning accounts system
- [Nostr Wallet Connect (NIP-47)](https://github.com/nostr-protocol/nips/blob/master/47.md) - Wallet protocol over Nostr
- [nostr-core](https://nostr-core.netlify.app) - Nostr + LNURL library used by NUTbits
- [@cashu/cashu-ts](https://www.npmjs.com/package/@cashu/cashu-ts) - Cashu TypeScript library
- [supertestnet/bankify](https://github.com/supertestnet/bankify) - Original inspiration for this project
- [bitcoinmints.com](https://bitcoinmints.com) - Directory of Cashu mints

## License

[AGPL-3.0](LICENSE) - Free to use, modify, and distribute. If you run a modified version as a network service, you must share your source code.
