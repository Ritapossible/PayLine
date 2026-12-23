# Deploying Payline (testnet)

This is the setup for running the API, the sandbox anchor and the MCP server on a
host such as Railway. It is config and steps only: nothing here creates an
account or deploys anything by itself. The web app goes on Vercel separately.

Payline runs on **Stellar testnet only**. The image sets `STELLAR_NETWORK=testnet`
and every service refuses to start with anything else.

## What runs

| Service | Start command | Health | Needs |
| --- | --- | --- | --- |
| anchor | `node --import tsx services/anchor/src/main.ts` | `GET /health` | Postgres, Horizon and Soroban RPC (testnet) |
| feed | `node --import tsx services/feed/src/main.ts` | its log (`naira price … published`) and the feed's age on `/judge` | Soroban RPC (testnet), CoinGecko and Coinbase |
| api | `node --import tsx services/api/src/main.ts` | `GET /health` | Postgres, the anchor, Soroban RPC (testnet), the x402 facilitator |
| mcp | `node --import tsx services/mcp/src/main.ts` | `GET /health` | the API |

All four come from one image, built from the `Dockerfile` at the root. The
start command picks the service; the image's default is the API. The image holds
no secret: `.dockerignore` keeps `.env` out, and every secret is set as a
variable on the host.

The API and the anchor share one Postgres 16 database. Each keeps its tables in
its own schema (the anchor in `public`, the API in its own) and runs its own
migrations at start, one process at a time behind an advisory lock.

The API's `GET /health` checks Postgres (`503` with `database: "down"` when it
does not answer within 2 seconds) and, on the copy that runs the worker, reports
when each worker loop last finished a pass (`worker.loops`). Every copy serves
HTTP; one at a time holds the worker lock on a Postgres connection of its own.
The others poll for it every few seconds, so they stop at once on `SIGTERM`. If
the lock's connection drops (each loop checks it before every pass), the
worker exits so the host restarts it, because another copy may already have
taken over. A loop stuck in one pass for `API_WORKER_STALE_SECONDS` makes the
process exit the same way.

## Order and wiring

> **Done on 21 Dec 2026** (the new IDs are in `deploy/testnet.json` and `.env`,
> and every smoke below ran again on them). Repeat these steps only when the
> contract changes again, or to start over on fresh contracts.
>
> **23 Dec: every business runs its own payroll.** `payline_registry`'s
> interface changed again: `invite_payee`, `remove_payee`, `reinvite_payee`,
> `run_payroll` and `run` take the employer first, and the config has no
> treasury. The API refuses to start against an older registry ("a
> single-employer payline_registry"). The hosted registry is now
> `CBDVMNABESLB7NRZQWPFMCND4VM2NBRBZKWSAT7QWHA43QX5MVC7EZUL` (in
> `deploy/hosted.json` and `.env.hosted`). On the VPS: pull the new image, set
> `PAYLINE_CONTRACT_ID` to it in `secrets/api.env` and `secrets/anchor.env`
> (or run `PAYLINE_ENV=hosted pnpm hosted:env` again and copy the files),
> restart, then reseed the demo team against the hosted API
> (`PAYLINE_ENV=hosted API_BASE_URL=https://api.payline.r3ta.xyz pnpm seed:demo`).
> For local development run `pnpm deploy:registry` once to get a registry on
> the new interface.
>
> **Before hosting this version: redeploy the contracts.** The 21 Dec 2026
> changes alter `payline_registry`'s interface: each `run_payroll` leg now
> carries `expected_usdc_wallet`, one deposit may fund several payouts, and the
> registry has an optional bank-proof gate. A registry deployed before that
> refuses every payroll run this version builds. The API and the anchor check
> at start and refuse to run against an older registry ("this
> PAYLINE_CONTRACT_ID is an older payline_registry; redeploy with pnpm
> deploy:registry"). Do this once, from your machine, before the services go up:
>
> 1. Build the contracts: `stellar contract build` in `contracts/` and in
>    `contracts/treasury_account/`.
> 2. `pnpm deploy:registry`: a new registry with the naira rate feed (deployed
>    once, reused after). It writes `PAYLINE_CONTRACT_ID` and
>    `RATE_FEED_CONTRACT_ID` to `.env` and `deploy/testnet.json`.
> 3. `pnpm deploy:bank-proof`: a proof contract bound to the new registry
>    (`BANK_PROOF_CONTRACT_ID`).
> 4. `pnpm deploy:treasury-kit`: the passkey wallet parts (`TREASURY_KIT_*`).
> 5. Put the new IDs in the host's variables: `PAYLINE_CONTRACT_ID` on the API and
>    the anchor, `RATE_FEED_CONTRACT_ID` (with `RATE_FEED_SECRET`) on the feed
>    service, `BANK_PROOF_CONTRACT_ID` on the anchor, and the `TREASURY_KIT_*` IDs on the
>    API. Never edit `deploy/testnet.json` by hand: the scripts keep it.
> 6. Run the smokes again against the new IDs: `pnpm smoke:registry`,
>    `pnpm smoke:treasury-account`, then `pnpm smoke:payroll` and
>    `pnpm smoke:funding` once the API and the anchor are up.
> 7. The web app takes its contract IDs for /judge from `deploy/testnet.json`
>    when it is built (`apps/web/src/lib/judge/evidence.ts`, checked by its
>    test): copy the new values there, commit both, and redeploy the site.

1. **Postgres.** One Postgres 16 database.
2. **anchor.** Give it a public https URL, then set `ANCHOR_BASE_URL` to exactly
   that URL. Its host is the anchor's SEP-10 home domain. At start the anchor
   reads the contract and refuses to start unless `ANCHOR_SECRET`,
   `SETTLER_SECRET` and `USDC_ISSUER` are the ones the contract was built with.
   Set `ANCHOR_API_CLIENTS` to the public key (G...) of the API's
   `API_ANCHOR_CLIENT_SECRET`: only that account may use the anchor's private
   routes (`/payouts`, `/bank-accounts`, `/payroll`), and the anchor refuses to
   start without it.
3. **api.** Set `ANCHOR_URL` to the same URL as the anchor's `ANCHOR_BASE_URL`
   (the API signs in to the anchor with SEP-10, and the home domain has to
   match). The API reads the anchor's `stellar.toml` at its first anchor call,
   so it starts while the anchor is down (anchor calls answer `503
   anchor_unavailable` meanwhile). Set
   `API_BASE_URL` to the API's own public https URL: its host is the sign-in
   home domain and the base of every link the API returns.
4. **mcp.** Set `PAYLINE_API_URL` to the API's public URL.
5. **web** (`apps/web`, a Next.js app, for example on Vercel with root directory `apps/web`). Set `NEXT_PUBLIC_PAYLINE_API_URL` to the API's public URL and add the site's origin to the API's `API_CORS_ORIGINS`. The app's `build` script compiles `packages/sdk` first, so Vercel's default settings work with no custom build command. For email and Google sign-in, set `NEXT_PUBLIC_PRIVY_APP_ID` to the same Privy app id as the API's `PRIVY_APP_ID` and add the site's origin to the Privy app's allowed origins; leave it empty and the sign-in page offers the Stellar wallet only.

When the contract is redeployed, put the new ID in `PAYLINE_CONTRACT_ID` on
both the anchor and the API. Since 21 Dec the registry checks naira rates
against an oracle: `pnpm deploy:registry` also deploys the naira feed (once)
and saves `RATE_FEED_CONTRACT_ID`. Set it and `RATE_FEED_SECRET` on the feed
service (see "### feed" below), which publishes the naira price every thirty
minutes; without it the price goes stale within two hours and the contract
refuses naira legs (`docs/ORACLE.md`). Never set `RATE_FEED_SECRET` on the
anchor: in production the anchor refuses to start with it.
The anchor refuses to start against a registry without the rate guard.
A new registry also needs a new `payline_bank_proof` (`pnpm deploy:bank-proof`),
because the proof contract is bound to one registry.

## VPS (Servarica, apps.r3ta.xyz)

The hosted back end: one Ubuntu 24.04 server running Docker Compose from
`deploy/vps/`: Postgres, the anchor, the API, the MCP server and Caddy (HTTPS).
It uses the **hosted** deployment, which has its own keys and contracts
(`.env.hosted`, `deploy/hosted.json`), not the development ones.

**1. The hosted deployment (done on 22 Dec, on the operator's machine).**
`PAYLINE_ENV=hosted pnpm setup:testnet` makes its keys, including a registry
admin that never leaves this machine. `PAYLINE_ENV=hosted pnpm deploy:registry`
deploys its registry and naira feed. To start over, run both again with a new
`.env.hosted`.

**2. DNS (Namecheap, Advanced DNS for r3ta.xyz).** Add three A records pointing at the server's IP:

| Type | Host | Value |
| --- | --- | --- |
| A | `api.payline` | the VPS IP |
| A | `anchor.payline` | the VPS IP |
| A | `mcp.payline` | the VPS IP |

Leave `payline` (the web app on Vercel) as it is. PayN's `api.payn` and
`anchor.payn` point at the same IP later (PayN's DEPLOY.md).

**3. The server, once.** As root:

```sh
apt-get update && apt-get install -y ca-certificates curl ufw
curl -fsSL https://get.docker.com | sh
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443 && ufw --force enable
mkdir -p /opt/payline
```

**4. The files.** On the operator's machine, `PAYLINE_ENV=hosted pnpm hosted:env`
writes `deploy/vps/secrets/` (owner-only, git-ignored): `postgres.env`,
`anchor.env`, `feed.env`, `api.env`, `mcp.env` and `vercel.env`. It sets the public URLs,
`ANCHOR_API_CLIENTS`, the `*_TRUST_PROXY=1` hop for Caddy and the demo payroll
key, and refuses to run if the hosted registry's admin is its treasury. Then copy
the folder, secrets included, over SSH only:

```sh
scp -r deploy/vps root@<VPS IP>:/opt/payline/
```

**5. Start.** The image is built by GitHub Actions (`.github/workflows/image.yml`)
and pushed to `ghcr.io/ritapossible/payline`. It holds no secret, so make the
package public once (GitHub, your profile, Packages, `payline`, Package
settings, Change visibility), then on the server:

```sh
cd /opt/payline/vps && docker compose pull && docker compose up -d
docker compose ps && docker compose logs -f --tail 50 api anchor
```

Without a public package, `docker compose build` builds the same image on the
server instead (a few minutes; the swap above is for this). Caddy gets
certificates once DNS points at the server. Check:
`curl https://api.payline.r3ta.xyz/health`,
`curl https://anchor.payline.r3ta.xyz/.well-known/stellar.toml`,
`curl https://api.payline.r3ta.xyz/v1/reserves`.

**6. Seed the demo team on the hosted API**, from the operator's machine (the
admin key signs the invites locally; owners accept through the API):

```sh
PAYLINE_ENV=hosted API_BASE_URL=https://api.payline.r3ta.xyz pnpm seed:demo
curl https://api.payline.r3ta.xyz/v1/demo/payroll
```

**7. Vercel.** Paste `deploy/vps/secrets/vercel.env` into the project's
Environment Variables (Production) and redeploy, since the `NEXT_PUBLIC_` values
are read at build time. `LIVE_DEMO_PAYER_SECRET` is server-only.

**Updates.** Push to `main`; when the Image workflow is green, on the server:
`docker compose pull && docker compose up -d`. Every image is also tagged with
its commit SHA, so a release can be pinned and rolled back exactly:
`PAYLINE_TAG=<commit sha> docker compose up -d` (put `PAYLINE_TAG=…` in
`deploy/vps/.env` to keep it). For judging, pin the release you tested
rather than following `main`, so a later push can't change what judges see
until you pull it on purpose.

**Backups.** The `backup` service writes a compressed `pg_dump` of the payline
database to `deploy/vps/backups/` once a day (the first one when it starts) and
keeps 14 days; a failed dump leaves no file and logs `backup: pg_dump failed`
(`docker compose logs backup`). These copies live on the same disk as the
database, so they don't survive losing the server: copy them off it regularly,
for example from your own computer once a day:
`rsync -a root@SERVER:/opt/payline/vps/backups/ ./payline-backups/`
(or `scp`). A dump holds bank account names and email addresses, so keep the copy
somewhere private.
Restore into an empty database with
`gunzip -c backups/payline-DATE.sql.gz | docker compose exec -T postgres psql -U payline payline`
(as the `payline` role, so the restored tables belong to it).

**Top-ups.** The demo treasury holds about 60 test USDC and each demo run spends
about 3. `PAYLINE_ENV=hosted pnpm setup:testnet` tops it up again (it buys test
USDC with friendbot XLM); nothing on the server changes.

## Private receipts on the hosted site

The hosted registry was deployed from the same contract, so it already has the
private-receipt tree and `verify_receipt_proof`. Turning it on takes one shared
secret on the anchor and the API, the same value in both, made on the VPS and
never printed:

```sh
cd /opt/payline/vps/secrets
S=$(openssl rand -hex 32)
for f in anchor.env api.env; do grep -q '^PROOF_SECRET=' "$f" || echo "PROOF_SECRET=$S" >> "$f"; done
unset S
cd .. && docker compose up -d anchor api
```

Never change it afterwards: proofs for receipts already in the tree need the
same value. Within a minute the anchor commits paid payouts to the tree, five
per pass, earlier ones included. `https://api.payline.r3ta.xyz/health` then
shows `"private_receipts": true`, and every paid payout in the dashboard gets a
**Private receipt** card: it makes the proof and has the contract check it,
plus a tampered copy it must refuse. The check runs through the site's
`POST /api/zk-verify` (a simulation of `verify_receipt_proof` on testnet;
nothing is signed).

## Test USDC faucet

People who sign in with email or Google get a passkey wallet, a contract
(`C…`). Circle's faucet pays ordinary Stellar accounts (`G…`), so the API can
run a small faucet of its own: a "Get 25 test USDC" button on the dashboard
sends test USDC straight to the signed-in person's own passkey wallet. The
caller chooses neither the wallet nor the amount; each person and each wallet
gets one claim per 24 hours, and everyone shares a daily total
(`FAUCET_USDC_PER_CLAIM`, default 25; `FAUCET_USDC_PER_DAY`, default 500),
counted in Postgres under one lock. It is off unless `FAUCET_SECRET` is set,
and needs the passkey wallets on.

Make the key on the server, so the secret is never copied anywhere. It is
written into `api.env`, funded with testnet XLM and given a USDC trustline, and
only the public key is printed:

```sh
cd /opt/payline/vps
docker compose run --rm --user root -v ./secrets:/secrets api \
  node --import tsx services/api/src/new-faucet-key.ts /secrets/api.env
docker compose up -d api
```

Then send test USDC to the printed `G…` address (faucet.circle.com takes it).
`/health` reports the faucet's account, and `pnpm monitor` warns below 100
USDC or 20 XLM. When it runs dry, the button says so and points to Circle's
faucet; nothing else stops.

## x402 facilitator

Agents pay over x402: they sign a USDC transfer and the facilitator checks it
and submits it. The public facilitator at x402.org refuses any Stellar payment
whose network fee is above 50,000 stroops; while testnet rent is high, a signed
transfer costs about 98,000 (mostly rent on the signature's nonce), so every
agent payment came back `402`. The API can run the same open-source
facilitator itself, with its own ceiling (`X402_FACILITATOR_MAX_FEE_XLM`). It
checks the same things: amount, asset, recipient, network, and that the payment
can't move the facilitator's own funds. A signed payment can be settled once;
the chain refuses its nonce the second time.

Make its key on the server, so the secret is never copied: it is written into
`secrets/api.env`, funded by friendbot, and only the public key is printed.

```sh
cd /opt/payline/vps
docker compose run --rm --user root -v ./secrets:/secrets api node --import tsx services/api/src/new-facilitator-key.ts /secrets/api.env
docker compose up -d api
```

`/health` then shows `x402_facilitator: { kind: "payline", account: "G…" }`,
and the hourly monitor checks that account's XLM.

## Monitoring

`.github/workflows/monitor.yml` runs `node scripts/monitor.ts` every hour. It reads only public data,
needs no keys, and fails the run (GitHub then emails the repository owner) when:

- the API, anchor or MCP server's `/health` does not answer `200` with `ok: true`;
- the anchor has a payout, payroll leg or deposit waiting for a person, or its worker is stale;
- `/v1/reserves` shows the anchor holding less USDC than it owes, or the price oracle has no fresh naira price;
- an account that pays fees holds less XLM than it needs (relayer 2,000, rate feed publisher 3,000,
  settler 500, treasury 500, anchor 200). Top these up with testnet XLM from friendbot.

Run it by hand with `node scripts/monitor.ts` (Node 22.18 or later), or from the Actions tab.

## Railway

These are the steps in Railway's dashboard. One project, four services:

1. Add a Postgres database.
2. Add three services from the GitHub repo, named `anchor`, `api` and `mcp`.
   Railway builds the root `Dockerfile` for each. In each service's settings set:
   - **Custom start command:** the start command from the table above.
   - **Healthcheck path:** `/health`. The first start runs migrations and the
     contract check before it listens, so allow about two minutes.
   - **Restart policy:** on failure.
   - **Networking:** generate a public domain. Each service listens on the
     `PORT` Railway sets.
3. Set the variables below. Railway's reference variables save copying:
   `DATABASE_URL=${{Postgres.DATABASE_URL}}`,
   `ANCHOR_BASE_URL=https://${{anchor.RAILWAY_PUBLIC_DOMAIN}}` (on the anchor),
   `ANCHOR_URL=https://${{anchor.RAILWAY_PUBLIC_DOMAIN}}` and
   `API_BASE_URL=https://${{api.RAILWAY_PUBLIC_DOMAIN}}` (on the API),
   `PAYLINE_API_URL=https://${{api.RAILWAY_PUBLIC_DOMAIN}}` (on the MCP server).
4. Behind Railway's proxy set `API_TRUST_PROXY=1`, `ANCHOR_TRUST_PROXY=1` and `MCP_TRUST_PROXY=1`. One
   trusted hop means the rate limits count the address Railway's proxy saw, and
   a forged `X-Forwarded-For` changes nothing. A hop count is only right for a
   service that can be reached solely through that proxy. Anything else in the
   same Railway project might reach a service over the private network and skip
   the proxy, so keep only Payline's own services in that project.

### Custom domains (payline.r3ta.xyz)

The web app is live at `https://payline.r3ta.xyz`. The back end uses three
subdomains of it, one per service:

| Service | Domain |
| --- | --- |
| api | `api.payline.r3ta.xyz` |
| anchor | `anchor.payline.r3ta.xyz` |
| mcp | `mcp.payline.r3ta.xyz` |

For each service, after it is running on its Railway domain:

1. In Railway, open the service, then **Settings → Networking → Custom Domain**,
   and enter its domain. If Railway asks for a port, give the one the service
   listens on (the `PORT` it sets). Railway shows a **CNAME** target.
2. At Namecheap (**Domain List → r3ta.xyz → Manage → Advanced DNS → Add New
   Record**) add a **CNAME Record** with **Host** `api.payline` (or
   `anchor.payline`, `mcp.payline`) and **Value** the target Railway showed.
   If Railway also shows a **TXT** record to verify the domain, add that too,
   exactly as shown.
3. Wait for Railway to show the domain as verified with a certificate (minutes,
   sometimes up to an hour).
4. Point the variables at the custom domains instead of the Railway ones, and
   redeploy: `ANCHOR_BASE_URL` and `ANCHOR_URL` =
   `https://anchor.payline.r3ta.xyz`, `API_BASE_URL` and `PAYLINE_API_URL` =
   `https://api.payline.r3ta.xyz`, and on Vercel `NEXT_PUBLIC_PAYLINE_API_URL`
   = `https://api.payline.r3ta.xyz` (then redeploy the site, since `NEXT_PUBLIC_`
   values are read at build time).
5. Check `https://api.payline.r3ta.xyz/health`,
   `https://anchor.payline.r3ta.xyz/health` and
   `https://mcp.payline.r3ta.xyz/health`.

Set `API_CORS_ORIGINS=https://payline.r3ta.xyz` on the API, and add
`https://payline.r3ta.xyz` to the allowed origins of Payline's Privy app.
In the Privy dashboard, also turn on identity tokens ("Return user data in an
identity token"): invites by email use the email Privy verified, which arrives
only in that token.
Passkeys are tied to the site's host name, so send everyone to
`payline.r3ta.xyz` only (redirect the `vercel.app` domain to it in Vercel).

One copy of each service is enough for the demo. More copies of the HTTP side
are safe (only one worker acts at a time, behind a Postgres lock), but each copy
keeps its own per-minute rate limits.

Any other host that builds a Dockerfile (Pxxl, Fly, Render) works the same way:
same image, same start commands, same variables, `/health` as the check.

## Secrets

Every secret below comes from the `.env` that `pnpm setup:testnet` wrote on your
own machine. Paste each value into the host's variables. Never commit them, never
put them in the Dockerfile, and never print them in a log.

These stay on your machine and are never set on a server: `TREASURY_SECRET`
(the employer's treasury signs payroll itself), `FEES_SECRET`,
`AGENT_DEMO_SECRET` and the `DEMO_*` keys.

A second exception, on the API only: `API_DEMO_PAYROLL_SECRET`, the treasury of the
**hosted** registry (its own keys and contracts, made with `PAYLINE_ENV=hosted`),
which is never its admin and holds a small testnet balance. See the variable below.

One exception: `LIVE_DEMO_PAYER_SECRET`, the small test wallet behind the live
step on `/demo`, goes on the web host as a server-only variable (no
`NEXT_PUBLIC_` prefix), never on the API. See "Live demo on /demo" below.

## Variables

**Secret** means a key or token: set it as a variable on the host, never in git.

### anchor

| Variable | Required | Secret | Value |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | yes | The shared Postgres |
| `STELLAR_NETWORK` | no | no | `testnet` (set by the image; anything else is refused) |
| `PAYLINE_CONTRACT_ID` | yes | no | The `payline_registry` contract ID |
| `USDC_ISSUER` | yes | no | The testnet USDC issuer the contract uses |
| `ANCHOR_SECRET` | yes | yes | The anchor account; must be the contract's anchor |
| `SETTLER_SECRET` | yes | yes | The settler account; must be the contract's settler |
| `SEP10_SIGNING_SECRET` | yes | yes | Signs SEP-10 challenges only |
| `SEP10_JWT_SECRET` | yes | yes | Signs SEP-10 tokens (32+ bytes) |
| `BANK_REF_SECRET` | yes | yes | Keys the on-chain bank references (32+ bytes). Never change it once payouts exist |
| `ANCHOR_BASE_URL` | yes on a host | no | The anchor's public https URL (default `http://localhost:8787`, refused on a host: when `NODE_ENV` is `production` or `RAILWAY_ENVIRONMENT` is set). `stellar.toml`, the SEP-10 issuer and the SEP-24 form links are built from it, so wallets reach the anchor only if it is right |
| `ANCHOR_API_CLIENTS` | yes | no | Comma-separated public keys (G...) of the API's `API_ANCHOR_CLIENT_SECRET`. Only these SEP-10 accounts may use `/payouts`, `/bank-accounts`, `/payroll` and the `payline_bank_*` quote fields. Locally, with one shared `.env`, it may be left empty: the public key of `API_ANCHOR_CLIENT_SECRET` is used |
| `ANCHOR_API_CLIENT_PER_MINUTE` | no | no | Requests per minute that make the anchor ask the bank (quotes, bank-account checks), per API client account (default 3000). The API's own SEP-10 requests skip the per-address limits, since it serves every caller from one address; keep this above the API's `API_KEYLESS_QUOTES_PER_MINUTE` |
| `ANCHOR_TRUST_PROXY` | yes on a host | no | `1` behind Railway's proxy, so the per-address rate limits count the address the proxy saw. Also takes `false` (default), a list of proxy addresses, or `true` |
| `PORT` | set by the host | no | The port to listen on; `ANCHOR_PORT` wins if both are set |
| `ANCHOR_PORT` | no | no | Local port (default 8787) |
| `ANCHOR_SPREAD_BPS` | no | no | Spread below the CBN rate (default 100) |
| `QUOTE_TTL_SECONDS` | no | no | How long a quote lasts (default 300) |
| `ANCHOR_POLL_MS` | no | no | How often the worker reads Horizon (default 5000) |
| `ANCHOR_WORKER_STALE_SECONDS` | no | no | Once no worker stage has finished without an error for this long (default 600), the worker's process logs it and exits with code 1, so the host's restart policy (on failure) starts it again; `/health` on that process answers 503 meanwhile, for monitoring. A failing health check does not restart a running Railway service, so the exit is what recovers a stuck worker. Standby copies answer 200 and never exit for this |
| `ANCHOR_RETENTION_DAYS` | no | no | Quotes, SEP-38 quotes and SEP transactions that never became a payout are deleted this many days after they expired (default 30; `0` keeps them) |
| `NOMBA_CLIENT_ID` | no | yes | Nomba sandbox; set all three or none |
| `NOMBA_CLIENT_SECRET` | no | yes | Nomba sandbox |
| `NOMBA_ACCOUNT_ID` | no | no | Nomba sandbox |
| `SANDBOX_ASSUME_PAID_AFTER_SECONDS` | no | no | Sandbox only. Refused when the Nomba keys are set, and on a public https `ANCHOR_BASE_URL` unless `ANCHOR_ALLOW_SANDBOX_ASSUME_PAID=true` |
| `ANCHOR_ALLOW_SANDBOX_ASSUME_PAID` | with the above on a host | no | `true` confirms that a public demo anchor may treat accepted sandbox transfers as paid |
| `RATE_FEED_SECRET` | never | yes | Belongs to the feed service only. With `NODE_ENV=production` (the image) the anchor refuses to start if it is set |
| `RECLAIM_ORG_SECRET` | no | yes | zkTLS bank proofs, off when empty: a Reclaim Builder organisation token (`rorg_…`). Set it with `BANK_PROOF_CONTRACT_ID` or not at all. Anchor server only; the host needs outbound access to `wss://attestor.reclaimprotocol.org` (`docs/BANK_PROOF.md`) |
| `BANK_PROOF_CONTRACT_ID` | with `RECLAIM_ORG_SECRET` | no | The `payline_bank_proof` contract from `pnpm deploy:bank-proof`; the anchor refuses to start if it reads another registry or proves another endpoint |
| `PROOF_SECRET` | no | yes | Private receipts, off when empty: the anchor commits each paid payout to the contract's private-receipt tree under a holder derived from it (32+ bytes, not `BANK_REF_SECRET`). Set it only on a contract deployed with `commit_receipt`, and never change it once receipts are committed (`PRIVATE_RECEIPTS.md`) |

`ANCHOR_SECRET`, `SETTLER_SECRET` and `SEP10_SIGNING_SECRET` must be three different keys; the anchor refuses to start otherwise. The passkey relayer and treasury-kit variables (`PASSKEY_RELAYER_SECRET`, `TREASURY_KIT_*`) belong to the API only.

### api

| Variable | Required | Secret | Value |
| --- | --- | --- | --- |
| `DATABASE_URL` | yes | yes | The shared Postgres |
| `STELLAR_NETWORK` | no | no | `testnet` (set by the image; anything else is refused) |
| `STELLAR_RPC_URL` | no | no | Soroban RPC (default the public testnet RPC) |
| `PAYLINE_CONTRACT_ID` | yes | no | The `payline_registry` contract ID |
| `USDC_ISSUER` | yes | no | The testnet USDC issuer the contract uses |
| `API_SEP10_SIGNING_SECRET` | yes | yes | Signs Stellar sign-in challenges only |
| `API_SESSION_SECRET` | yes | yes | Signs sign-in tokens (32+ bytes) |
| `API_ANCHOR_CLIENT_SECRET` | yes | yes | The API's key for signing in to the anchor; holds no money |
| `API_ACCOUNT_REF_SECRET` | yes | yes | Keys the bank-account hash behind the agent limits (32+ bytes) |
| `API_WEBHOOK_SECRET` | yes | yes | Webhook signing secrets are derived from it (32+ bytes) |
| `API_BASE_URL` | yes on a host | no | The API's public https URL. Required (no localhost default) when `NODE_ENV=production` or `RAILWAY_ENVIRONMENT` is set |
| `ANCHOR_URL` | yes on a host | no | Exactly the anchor's `ANCHOR_BASE_URL`. Required like `API_BASE_URL`. The API reads the anchor's `stellar.toml` at its first anchor call, not at start, so it starts and serves while the anchor is down (anchor calls answer `503 anchor_unavailable` meanwhile) |
| `NODE_ENV` | set by the image | no | `production` marks a hosted deployment: localhost defaults are refused |
| `RAILWAY_ENVIRONMENT` | set by Railway | no | Also marks a hosted deployment |
| `API_WORKER_STALE_SECONDS` | no | no | When one of the worker's loops (payout sync, payroll sync, funding sync, webhook delivery) has been in the same pass for this long (default 600), the process logs it and exits with code 1 for the host to restart it. A loop whose passes fail is not stuck and is left alone |
| `API_KEYLESS_QUOTES_PER_MINUTE` | no | no | Unpaid `POST /v1/x402/payouts` calls per minute across every caller together (default 300): each asks the anchor for a firm quote. Keep it below the anchor's `ANCHOR_API_CLIENT_PER_MINUTE`, so keyless traffic cannot use up what signed-in payouts and payroll share. Over it the API answers `429 rate_limited` |
| `DATABASE_CONNECT_TIMEOUT_MS` | no | no | How long to wait for a Postgres connection before failing the request (default 10000) |
| `DATABASE_STATEMENT_TIMEOUT_MS` | no | no | Postgres `statement_timeout` for every statement (default 30000; migrations are exempt) |
| `PORT` | set by the host | no | The port to listen on; `API_PORT` wins if both are set |
| `API_PORT` | no | no | Local port (default 8788) |
| `API_CORS_ORIGINS` | no | no | The web app's origins, comma separated |
| `API_TRUST_PROXY` | yes on a host | no | `1` behind Railway's proxy. Also takes `false`, a list of proxy addresses, or `true` |
| `API_SYNC_MS` | no | no | The pause between passes of each worker loop: payout sync, payroll sync, funding sync and webhook delivery run as separate loops on the one copy that holds the worker lock (default 3000) |
| `API_WEBHOOK_ALLOW_PRIVATE` | no | no | Always `false` on a host |
| `FACILITATOR_URL` | no | no | The x402 facilitator. Reached at the first x402 call, not at start; until it answers, `POST /v1/x402/payouts` answers `503 x402_unavailable` and everything else works. Not used when `X402_FACILITATOR_SECRET` is set |
| `X402_FACILITATOR_SECRET` | no | yes | Runs PayLine's own x402 facilitator inside the API instead of using `FACILITATOR_URL`: a testnet account holding XLM only, used for nothing else, that submits each agent payment and pays its network fee. Needed while testnet rent is high: the public facilitator refuses any payment above 50,000 stroops and a signed transfer costs about 98,000. See "x402 facilitator" |
| `FAUCET_SECRET` | no | yes | Turns on the in-app test USDC faucet for passkey wallets (`POST /v1/me/faucet`); needs the passkey wallets on. Its own testnet account, holding test USDC and XLM only and used for nothing else. Make it with `new-faucet-key.ts` (see "Test USDC faucet") |
| `FAUCET_USDC_PER_CLAIM` | no | no | USDC per claim (default `25`, at most 100). One claim per person and per wallet per 24 hours |
| `FAUCET_USDC_PER_DAY` | no | no | USDC for everyone per 24 hours (default `500`, at most 10,000) |
| `X402_FACILITATOR_MAX_FEE_XLM` | no | no | Most network fee the facilitator pays for one agent payment (default `0.05`, about five times today's cost); a dearer payment is refused before anything is sent |
| `X402_FACILITATOR_MAX_SETTLES_PER_DAY` | no | no | Most agent payments the facilitator settles in a UTC day, across every API copy (default 500, so at most 25 XLM a day at the default fee ceiling); past it a payment answers 402 `facilitator_daily_budget` and nothing is sent |
| `AGENT_CAP_PER_PAYMENT_NGN` | no | no | Largest single agent payout in naira |
| `AGENT_CAP_PER_DAY_NGN` | no | no | Agent naira per 24 hours, per wallet and per bank account |
| `PRIVY_APP_ID` | no | no | Payline's own Privy app id (public); empty turns Privy sign-in off |
| `CCTP_RELAYER_SECRET` | no | yes | The CCTP relayer: a testnet account that holds XLM only and sends Circle's `mint_and_forward`. Empty turns `/v1/funding/cctp` off |
| `CCTP_IRIS_URL` | no | no | Circle's attestation API (default `https://iris-api-sandbox.circle.com`; the mainnet URL is refused) |
| `CCTP_MAX_FEE_USDC` | no | no | Highest fee Circle may take from a burn (default `0.0005`) |
| `CCTP_MIN_FINALITY` | no | no | `2000` Standard (default) or `1000` Fast |
| `PASSKEY_RELAYER_SECRET` | no | yes | The passkey wallet relayer: a testnet account that holds XLM only, deploys each person's passkey wallet and pays the fee for what that wallet approves. It is never a signer on any wallet. Empty turns `/v1/passkey-wallet` off |
| `TREASURY_KIT_WEBAUTHN_VERIFIER` | with the relayer | no | The passkey verifier contract from `pnpm deploy:treasury-kit` |
| `TREASURY_KIT_THRESHOLD_POLICY` | with the relayer | no | The threshold policy contract from `pnpm deploy:treasury-kit` |
| `TREASURY_KIT_SPENDING_POLICY` | with the relayer | no | The spending-limit policy contract from `pnpm deploy:treasury-kit` |
| `TREASURY_KIT_ACCOUNT_WASM_HASH` | with the relayer | no | The wallet code hash (64 hex) from `pnpm deploy:treasury-kit` |
| `PASSKEY_RELAYER_DAILY_XLM_PER_USER` | no | no | Most XLM the passkey relayer spends on network fees for one person's calls per rolling 24 hours (default 10). Further calls answer `429 relayer_budget_exceeded` |
| `PASSKEY_RELAYER_MAX_FEE_XLM` | no | no | Most XLM the passkey relayer pays for any one call (default 2). A dearer call is not sent and fails with `network_fee_too_high`. While testnet rent is high, a wallet's first settings change after creation renews its code for 30 days and costs about 110 XLM, so the hosted API uses 150 (and a daily budget of 400) |
| `PASSKEY_RELAYER_DAILY_XLM_TOTAL` | no | no | Most XLM the passkey relayer spends in total, for everyone, per rolling 24 hours: sponsored calls and wallet deploys (default 2000). Over it, calls answer `429 relayer_budget_exceeded` and new wallets wait. Keeps throwaway sign-ups from draining the relayer |
| `PASSKEY_WALLET_DEPLOY_MAX_XLM` | no | no | Most XLM the relayer pays to deploy one passkey wallet (default 150). The deploy is simulated first; a dearer one is not sent and fails with `network_fee_too_high`. Each deploy counts this amount against the daily total |
| `PASSKEY_WALLETS_PER_IP_PER_DAY` | no | no | New passkey wallets per caller IP per rolling 24 hours (default 3); more answer `429 rate_limited`. Behind Caddy, `API_TRUST_PROXY=1` (set by `pnpm hosted:env`) lets the API see the visitor's IP |
| `API_DEMO_PAYROLL_SECRET` | for the hosted demo | **yes** | `S...` secret of the **hosted** demo business (`TREASURY_SECRET` in `.env.hosted`), which turns on `POST /v1/demo/payroll`. The API refuses to start if this key is also the registry's admin, and signs nothing with it but one `run_payroll` call. Never the development treasury. Empty: no `/v1/demo` routes |
| `API_DEMO_PAYROLL_GROSS_USDC` | no | no | Gross USDC each demo payee is paid per run (default 1, at most 100) |
| `API_DEMO_PAYROLL_MAX_PAYEES` | no | no | Payees per demo run, the first ready ones by id (default 3, 1 to 10) |
| `API_DEMO_PAYROLL_MIN_INTERVAL_SECONDS` | no | no | Shortest gap between two demo runs, across every caller (default 300) |
| `API_DEMO_PAYROLL_MAX_RUNS_PER_DAY` | no | no | Most demo runs in any 24 hours, across every caller (default 8: about 24 USDC a day at the defaults, so a topped-up treasury lasts the judging window) |
| `PAYLINE_ENV` | no | no | Local tooling only, never on a server: `hosted` makes the scripts and a locally started service read `.env.hosted` and write `deploy/hosted.json`, the hosted demo's own keys and contracts. Unset: `.env` and `deploy/testnet.json` |
| `PROOF_SECRET` | no | yes | Exactly the anchor's `PROOF_SECRET`. Turns on `GET /v1/receipts/{id}/private-proof`, which builds a Groth16 proof from `packages/zk/artifacts` (answers 503 when empty) |

### mcp

| Variable | Required | Secret | Value |
| --- | --- | --- | --- |
| `PAYLINE_API_URL` | yes on a host | no | The API's public URL (falls back to `API_BASE_URL`) |
| `STELLAR_NETWORK` | no | no | `testnet` (set by the image) |
| `PORT` | set by the host | no | The port to listen on; `MCP_PORT` wins if both are set |
| `MCP_PORT` | no | no | Local port (default 8789) |
| `MCP_TRUST_PROXY` | yes on a host | no | `1` behind Railway's proxy. Also takes `false` or `true` |

The MCP server holds no key and no database.

### feed

The naira price publisher, apart from the anchor: its own container, env file
and key. It reads USDC's price in naira and dollars from CoinGecko and Coinbase
and publishes their average to `payline_rate_feed`, only when the two are within
`RATE_FEED_MAX_SOURCE_GAP_BPS`. No database, no port, no other key.

| Variable | Required | Secret | Value |
| --- | --- | --- | --- |
| `RATE_FEED_SECRET` | yes | yes | The feed's publisher key. Its own key: refused if it equals any anchor, settler, SEP-10, treasury, registry admin or facilitator key in the same env, or the registry's anchor, settler or admin. It holds XLM only and can do nothing but publish. Without this service running the feed goes stale within two hours and the contract refuses every naira leg (`docs/ORACLE.md`) |
| `RATE_FEED_CONTRACT_ID` | yes | no | The `payline_rate_feed` contract from `pnpm deploy:registry` |
| `PAYLINE_CONTRACT_ID` | yes on a host | no | The registry. At start the service checks the registry reads this feed and refuses to start if not |
| `RATE_FEED_INTERVAL_MS` | no | no | How often the price is published (default 1800000, thirty minutes; each publish pays storage rent, and the registry accepts a naira price up to two hours old) |
| `RATE_FEED_MAX_SOURCE_GAP_BPS` | no | no | How far apart CoinGecko and Coinbase may be before nothing is published (default 150, 1.5%; from 10 to 400, inside the registry's 500 bps bands) |
| `STELLAR_NETWORK` | no | no | `testnet` (set by the image) |

### web

| Variable | Required | Secret | Value |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_PAYLINE_API_URL` | yes on a host | no | The API's public URL |
| `NEXT_PUBLIC_PRIVY_APP_ID` | no | no | The same Privy app id as the API's `PRIVY_APP_ID`; empty means wallet-only sign-in |
| `PAYLINE_API_URL` | no | no | The API's public URL for the live demo's and /judge's server routes; falls back to `NEXT_PUBLIC_PAYLINE_API_URL` |
| `LIVE_DEMO_PAYER_SECRET` | for the live demo | **yes** | `S...` secret of the live demo wallet, created by `pnpm setup:testnet` |
| `LIVE_DEMO_BANK_CODE` | for the live demo | no | Bank code of the Nomba sandbox account the demo pays, such as `058` |
| `LIVE_DEMO_ACCOUNT_NUMBER` | for the live demo | no | That sandbox account's 10-digit number; shown to visitors masked |
| `LIVE_DEMO_MIN_NGN`, `LIVE_DEMO_MAX_NGN` | no | no | Naira a visitor may pick; default `1000` and `2000`, at most `50000` |
| `LIVE_DEMO_MAX_USDC` | no | no | The most the demo wallet signs for one payout; default `5` |
| `LIVE_DEMO_DAILY_CAP` | no | no | Live payouts a day for each running instance; default `50` |
| `LIVE_DEMO_TOKEN_SECRET` | no | **yes** | 32+ characters that sign the live demo's ten-minute send token. Empty: a key derived one-way from `LIVE_DEMO_PAYER_SECRET` is used |
| `LIVE_DEMO_DISABLED` | no | no | `1` switches the live step off without removing the key |

The two `NEXT_PUBLIC_` variables are read when the site is built, so redeploy
after changing them. A production build without `NEXT_PUBLIC_PAYLINE_API_URL`
turns live sign-in off and offers the sample dashboard only, rather than point
visitors' browsers at `localhost`.

The site sends a Content-Security-Policy built from the same two variables:
`connect-src` allows only this site and the API's origin, and Privy's hosts are
allowed only when `NEXT_PUBLIC_PRIVY_APP_ID` is set. Sign-in and the dashboard
get a per-request nonce from `apps/web/src/middleware.ts` (they render per
request); every other page gets a fixed policy from `next.config.ts`. If the
dashboard can't reach the API after a domain change, rebuild with the new URL. The `LIVE_DEMO_*` variables and `PAYLINE_API_URL` are read
on every request.

## Treasury funding over CCTP (testnet)

`POST /v1/funding/cctp` lets the employer move USDC from Base Sepolia or Ethereum
Sepolia into the Stellar treasury with Circle's CCTP V2. It is on only when
`CCTP_RELAYER_SECRET` is set on the API. The relayer account pays Stellar fees
(XLM) for Circle's `mint_and_forward` and never holds USDC; `pnpm setup:testnet`
creates and funds it with Friendbot. The treasury already has its USDC trustline,
which the forwarder needs. The employer's source-chain wallet signs the burn
itself, so no EVM key is ever set on the server.

Every value below is copied from Circle's docs (checked 16 Dec 2026). The code
uses only the testnet column; the mainnet column is for reference and is not
wired anywhere, because Payline runs on testnet only.

| What | Testnet (used) | Mainnet (reference only) |
| --- | --- | --- |
| Stellar CCTP domain | `27` | `27` |
| Stellar CctpForwarder | `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ` | `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T` |
| Stellar TokenMessengerMinter | `CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP` | `CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL` |
| Stellar MessageTransmitter | `CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY` | `CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV` |
| Stellar USDC | `USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` (contract `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`) | `USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN` |
| EVM TokenMessengerV2 | `0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA` | `0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d` |
| EVM MessageTransmitterV2 | `0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275` | `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` |
| Base domain, USDC | `6`, Base Sepolia `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | `6`, `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Ethereum domain, USDC | `0`, Sepolia `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` | `0`, `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| Solana domain, USDC (not built yet) | `5`, Devnet `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` | `5`, `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| Attestation API | `https://iris-api-sandbox.circle.com` | `https://iris-api.circle.com` |

Sources:
- Stellar contracts: https://developers.circle.com/cctp/references/stellar-contracts
- EVM contracts: https://developers.circle.com/cctp/references/contract-addresses
- Domains: https://developers.circle.com/cctp/concepts/supported-chains-and-domains
- USDC addresses: https://developers.circle.com/stablecoins/usdc-contract-addresses
- Forwarder and hook data: https://developers.circle.com/cctp/references/stellar
- Inbound to Stellar walkthrough: https://developers.circle.com/cctp/quickstarts/transfer-usdc-stellar-arc
- Attestation API: https://developers.circle.com/api-reference/cctp/all/get-messages-v2
- Solana programs (for the next source chain): https://developers.circle.com/cctp/references/solana-programs

To try it end to end, see "Smoke path" in ARCHITECTURE.md's "Treasury funding over CCTP".

## Passkey wallets (testnet)

People who sign in with email or Google through Privy have no Stellar wallet, so
they could not approve anything that needs a signature (accepting an invite,
setting where their pay goes) without installing Freighter. A passkey wallet
fixes that: the site offers, right after sign-up and at "Link a Stellar wallet",
to make a Stellar smart wallet whose only owner is a passkey on their device.
They approve with a fingerprint or face unlock and no extension. Linking
Freighter stays as the other option.

The wallet is built on OpenZeppelin's `stellar-accounts` (MIT); see
[docs/TREASURY_ACCOUNT.md](docs/TREASURY_ACCOUNT.md) for the rules, the
treasury-level spending limit and what it does not do.

To turn it on:

1. Build the contracts in `contracts/treasury_account` (`stellar contract build`).
2. `pnpm setup:testnet` creates and funds the relayer (`PASSKEY_RELAYER_SECRET`,
   XLM only).
3. `pnpm deploy:treasury-kit` deploys the shared verifiers and policies once and
   uploads the wallet code. It writes the four `TREASURY_KIT_*` lines to `.env`.
4. Optional: `pnpm smoke:treasury-account` makes a throwaway wallet with a
   software passkey and checks that the spending limit holds on chain.
5. Set `PASSKEY_RELAYER_SECRET` and the four `TREASURY_KIT_*` values on the API.
   The browser's origin must be in `API_CORS_ORIGINS`, because the API checks each
   passkey approval against it.
6. A passkey belongs to the site's hostname. One made on a Vercel preview address
   only works there, so make real wallets on the site's final domain.

The relayer deploys each wallet and pays the network fee when a wallet's approval
is sent. It holds XLM only and is never a signer, so it cannot move anyone's
USDC. Keep it topped up with Friendbot.

## Live demo on /demo

`/demo` has a live step under "Live on testnet". A visitor picks a small naira
amount; the site's own server then acts as an outside agent: a test wallet pays
`POST /v1/x402/payouts` in test USDC over x402, the PayLine contract writes the
receipt on Stellar testnet, and the Nomba sandbox account gets the naira. The
screen follows the payout and links each step to stellar.expert. Until the
settings below are in place, the step says it turns on once the back end is
hosted, and the sample walk-through keeps working.

Before it signs, the demo wallet checks that the network is `stellar:testnet`,
that the money goes to the anchor account behind this payout's own deposit
address, that the amount is exactly the quoted total, and that the total is at
most `LIVE_DEMO_MAX_USDC`. Visitors choose only the amount; the bank account is
fixed by these settings.

To turn it on:

1. Host the anchor and the API as above, and check `GET /health` on the API.
2. Run `pnpm setup:testnet` on your machine. It creates the `liveDemo` wallet,
   funds it with Friendbot and buys 50 test USDC (about 50 live payouts at the
   default limits). Run it again to top the wallet back up.
3. On the web host (Vercel: Project → Settings → Environment Variables), add as
   server-only variables: `LIVE_DEMO_PAYER_SECRET` (from your `.env`),
   `LIVE_DEMO_BANK_CODE` and `LIVE_DEMO_ACCOUNT_NUMBER` (a Nomba sandbox test
   account, for example the `058:0554772814` the demo seed uses), and
   `PAYLINE_API_URL` if it differs from `NEXT_PUBLIC_PAYLINE_API_URL`. Redeploy.
4. Add a rate rule at the edge for `POST /api/demo/live/payouts` (Vercel:
   Firewall → Rules → Rate limit, for example 5 requests per 10 minutes per IP).
   This is the limit that holds across instances. The route also limits itself
   to 3 tries per visitor every 10 minutes, 30 an hour and
   `LIVE_DEMO_DAILY_CAP` a day, but it counts in memory, so each running
   instance counts on its own: these shape traffic. The limit on money is
   kept by the API in Postgres, shared by every instance: ₦100,000 per 24
   hours for the demo wallet and for the sandbox account it pays (see "Limits
   to know"). The wallet's balance is a second ceiling, so fund it with only
   what the demo may spend.
5. Open `/demo`, send ₦1,500 and check that every step turns green.

How the send route tells a visitor from a script: it answers only a request
whose `Origin` is this site (a browser always sends one on a POST; `curl`
sends none), carrying the ten-minute token that `GET /api/demo/live` issues.
Both can be copied by a determined script, so they raise the bar rather than
close the door: the API's durable daily cap per wallet, the edge rate rule
and the wallet balance are what bound the spend. Visitors are counted by Vercel's `x-real-ip` (or the right-most
`x-forwarded-for` hop elsewhere), never by the client-supplied first hop.

Limits to know:

- The API caps x402 payouts at ₦50,000 each and ₦100,000 per 24 hours for
  each paying wallet, refund wallet and bank account. The demo wallet and the
  sandbox account count against that, so at the default ₦2,000 most the demo
  manages about 50 payouts a day. To allow more on testnet, raise
  `AGENT_CAP_PER_DAY_NGN` on the API.
- The API allows 120 payout reads a minute from one address, and every visitor
  following a payout reads through the web host's address, once every 4 seconds.
  That is enough for a demo; a busy event would need a higher read limit.
- One live payout runs at a time per instance, so two visitors never race for
  the same USDC.
- `LIVE_DEMO_DISABLED=1` switches the step off at once if the wallet runs low.

## Judge checks on /judge

`/judge` has two live checks:

- **The private receipt check** asks Soroban testnet RPC to simulate `verify_receipt_proof` on the contract. It needs no key and no settings, and works as soon as the site is up. Answers are cached for 10 minutes.
- **The agent-cap check** sends the hosted API an x402 payout of ₦50,000.01 and expects `422 over_payment_limit`. Nothing is quoted or paid. It needs `PAYLINE_API_URL` (or `NEXT_PUBLIC_PAYLINE_API_URL`) on the web host. Until that is set, the page says the API isn't connected yet.

The agent-cap route answers only requests from the site itself. It allows 10 checks per visitor every 10 minutes, and gives a fresh answer at most every 15 seconds.

## Rate limits through the hosted MCP server

The MCP server forwards each agent's address to the API, but the API only
believes the address its own trusted hop saw. When both run on Railway, that is
the MCP server's address, so agents that come through the hosted MCP server
share one count on the API's keyless routes (10 name checks and 30 prices a
minute). The limits get stricter, never looser, and the money limits (per
payout, per wallet and per bank account per day) are counted in the database and
are not affected.

## Check the image on your machine

```
docker build -t payline .
docker run --rm --env-file .env -e ANCHOR_BASE_URL=http://localhost:8787 -p 8787:8787 payline node --import tsx services/anchor/src/main.ts
```

`--env-file` keeps whatever follows `#` on a line as part of the value, so use a
copy of `.env` without comments at the end of lines. Point `DATABASE_URL` at a
Postgres the container can reach.
