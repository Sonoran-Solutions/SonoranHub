# Self-Hosting Sonoran Hub

This guide deploys Sonoran Hub as a **private, isolated Docker Compose stack** on
a home server that already runs Jellyfin (or similar). Nothing is exposed to the
public internet: the hub binds to `127.0.0.1` and is reached over your Tailscale
tailnet via HTTPS.

The stack contains three services defined in `docker-compose.prod.yml`:

| Service    | Purpose                                             | Exposure                     |
| ---------- | --------------------------------------------------- | ---------------------------- |
| `postgres` | Private Postgres 16 database (named volume)         | Internal network only        |
| `migrate`  | One-shot schema migration (`scripts/migrate-db.mjs`) | Runs once, then exits       |
| `hub`      | Fastify API + built web app                         | `127.0.0.1:${HUB_PORT}` only |

Because the database is another container on a private network and the hub only
listens on loopback, Sonoran Hub runs **beside** Jellyfin without port or data
conflicts. Pick a free `HUB_PORT` (default `3080`) if something else uses it.

---

## 1. Prerequisites

- Docker Engine with the Compose v2 plugin (`docker compose version`).
- A running Tailscale daemon on the host (`tailscale status`).
- The repository checked out on the host.

---

## 2. Create `.env.prod`

Copy the template and fill in real values:

```bash
cp .env.prod.example .env.prod
chmod 600 .env.prod
```

Edit `.env.prod` and set at minimum:

- `POSTGRES_PASSWORD` — generate with `openssl rand -hex 24`.
- `SONORAN_OWNER_USERNAME` — your dashboard login name.
- `SONORAN_OWNER_PASSWORD_HASH` — see step 3.
- `SONORAN_AGENT_TOKEN` — generate with `openssl rand -hex 32` (used in step 6).
- `WEB_ORIGIN` — the Tailscale HTTPS URL you will serve in step 4, e.g.
  `https://my-host.tailnet-name.ts.net`.

`DATABASE_URL` normally stays commented out; the stack builds it automatically
from the `POSTGRES_*` values, pointing at the internal `postgres` service.

---

## 3. Generate the owner password hash

The hub never stores the plaintext owner password. Generate a scrypt hash
locally and paste it into `.env.prod` as `SONORAN_OWNER_PASSWORD_HASH`:

```bash
# Reads the password from SONORAN_OWNER_PASSWORD, piped stdin, or a muted prompt.
pnpm auth:set-owner --hash-only
```

Copy the single printed `scrypt$...` line into `.env.prod`:

```dotenv
SONORAN_OWNER_PASSWORD_HASH=scrypt$16384$8$1$<salt>$<hash>
```

> If you later want to write the hash straight to a running database instead of
> an env var, `pnpm auth:set-owner` (without `--hash-only`) uses `DATABASE_URL`
> and upserts the owner account.

---

## 4. Expose privately over HTTPS with Tailscale Serve

Start the stack hash-free first (step 5) and then configure Tailscale Serve so
browsers and the PWA get a trusted HTTPS origin without publishing any public
port.

The hub listens on loopback only, so Tailscale Serve proxies to it directly:

```bash
tailscale serve --bg http://127.0.0.1:3080
```

`tailscale serve` prints the tailnet HTTPS URL (for example
`https://my-host.tailnet-name.ts.net`). Use that exact value for `WEB_ORIGIN`.
Traffic stays inside your tailnet; no router port-forwarding or firewall change
is required.

> GitHub 60-second background polling works over this private setup: the hub
> polls the GitHub App outbound, so you do **not** need inbound webhooks or a
> public URL. Webhook ingestion (`GITHUB_WEBHOOK_SECRET`) is optional and only
> useful if you later expose a signed webhook endpoint.

---

> **Optional: Claude connector.** To let Claude manage projects and tickets, a
> few connector paths must be published with Tailscale Funnel on a separate
> port while the dashboard stays private. Follow
> [CLAUDE_CONNECTOR.md](CLAUDE_CONNECTOR.md); the connector stays off until
> `SONORAN_CONNECTOR_PUBLIC_URL` is set.

---

## 5. Start the stack

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build
```

This builds the image, starts Postgres, runs migrations to completion, then
starts the hub. Follow progress and confirm health:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod ps
docker compose -f docker-compose.prod.yml --env-file .env.prod logs -f hub
```

The hub is healthy when its `/health` check passes. Open the Tailscale HTTPS URL
from step 4 (or `http://127.0.0.1:3080` on the host) and log in with the owner
credentials from step 3.

---

## 6. Install the PWA

The web app is a responsive single-page app, so Chrome can install it as a
standalone Progressive Web App.

**Android (Chrome):**

1. Open the Tailscale HTTPS URL in Chrome (signed into your tailnet).
2. Menu → **Add to Home screen** / **Install app**.
3. Launch it from the home screen; it opens full-screen like a native app.

**Desktop (Chrome / Edge):**

1. Open the same HTTPS URL.
2. Click the **Install** icon in the address bar, or menu → **Install Sonoran
   Hub…**.
3. It then launches from the OS app launcher/dock.

Installing from HTTPS (not `http://127.0.0.1`) is required for the secure
service-worker and install prompts.

---

## 7. Connect Super X's Sonoran Agent

On the Super X machine, run the Sonoran Agent configured to reach this hub over
the tailnet WebSocket:

```bash
export SONORAN_HUB_URL="wss://<host>.<tailnet>.ts.net/agent/ws"
export SONORAN_AGENT_TOKEN="<the same value as in .env.prod>"
export SONORAN_MACHINE_NAME="super-x"
pnpm dev:agent
```

The Agent makes an **outbound** connection to
`wss://<host>.<tailnet>.ts.net/agent/ws` and presents `SONORAN_AGENT_TOKEN` as a
bearer token. The hub never dials into the Agent, so no inbound port is opened on
Super X. Once connected, the machine appears as `ONLINE` in the dashboard with
its telemetry and locally-permitted actions.

---

## 8. Daily automated backups

`scripts/backup-db.sh` produces an atomic `pg_dump` custom-format archive plus a
`.sha256` checksum and prunes old backups (default retention: 14 days).

Create a systemd **service** that runs the backup:

```ini
# /etc/systemd/system/sonoran-hub-backup.service
[Unit]
Description=Sonoran Hub database backup
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
WorkingDirectory=/opt/sonoran-hub
ExecStart=/opt/sonoran-hub/scripts/backup-db.sh --backup-dir /opt/sonoran-hub/backups --retention-days 14
```

And a **timer** to run it daily:

```ini
# /etc/systemd/system/sonoran-hub-backup.timer
[Unit]
Description=Daily Sonoran Hub database backup

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

Enable and start the timer:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now sonoran-hub-backup.timer
systemctl list-timers sonoran-hub-backup.timer
```

Backups land in `/opt/sonoran-hub/backups` as
`sonoran_hub_<timestamp>.dump` (+ `.sha256`), mode `0600`.

---

## 9. Verify a backup restores

Never trust a backup you have not restored. `scripts/restore-db.sh
--verify-only` checks the checksum, restores into a throwaway scratch database,
prints row counts, and always drops the scratch database again (via an `EXIT`
trap) — the live database is never touched:

```bash
./scripts/restore-db.sh --verify-only backups/sonoran_hub_<timestamp>.dump
```

Example output:

```text
Verifying checksum: backups/sonoran_hub_<timestamp>.dump.sha256
Checksum OK.
Verifying backups/sonoran_hub_<timestamp>.dump in scratch database sonoran_hub_restore_verify_12345...
Restore into scratch database succeeded. Row counts:
schema_migrations=7
projects=3
tickets=<absent>
machines=2
owner_accounts=1
Verification complete; scratch database will now be dropped.
Dropping scratch database sonoran_hub_restore_verify_12345...
```

Missing tables (e.g. `tickets` before that table exists) report `<absent>`
instead of failing, so older dumps still verify cleanly.

Run verification the same way from a cron/systemd job, or manually after each
backup, to catch corruption early.

---

## 10. Restoring over the live database (rare, destructive)

Only when you actually need to roll back production data:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.prod stop hub
./scripts/restore-db.sh --yes-overwrite backups/sonoran_hub_<timestamp>.dump
docker compose -f docker-compose.prod.yml --env-file .env.prod start hub
```

`--yes-overwrite` is required for a live restore; without it the script refuses.
It verifies the checksum first, then runs `pg_restore --clean --if-exists`
against the live database.

### Using an external database

Both scripts accept `--database-url <admin-url>` to use local `psql` /
`pg_restore` against an external Postgres instead of the Compose container:

```bash
./scripts/backup-db.sh  --database-url "postgresql://user:pass@db-host:5432/sonoran_hub"
./scripts/restore-db.sh --verify-only backups/sonoran_hub_<timestamp>.dump \
  --database-url "postgresql://admin:pass@db-host:5432/postgres"
```

The admin URL must be able to create/drop databases (for `--verify-only`) and
read the target database.
