# Rocket Wake — going live

Three things you buy/create yourself (nobody else can): a **domain**, a **VPS**,
and a **Google OAuth client** (see GOOGLE-SETUP.md). Everything else is scripted.

## 0. What you need

- A domain (~$12/yr — Cloudflare Registrar, Namecheap, Porkbun…). Example below
  uses `play.example.com`.
- A VPS: Hetzner CX22 (~€4/mo) or DigitalOcean Basic ($6/mo) is plenty to start —
  one box runs dozens of simultaneous matches. Pick Ubuntu 24.04.

## 1. Point DNS

At your registrar, add an **A record**: `play` → your VPS's IP. (With Cloudflare,
set it to "DNS only" — the game uses WebSockets and Cloudflare's proxy needs
extra config; add it later if you want DDoS fronting.)

## 2. Prepare the VPS (once)

```bash
ssh root@YOUR_VPS_IP
apt update && apt install -y docker.io docker-compose-v2 git ufw
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw enable
```

## 3. Ship the game

From your Mac (repo root):

```bash
rsync -a --exclude node_modules --exclude client/dist --exclude server/data \
  ./ root@YOUR_VPS_IP:/opt/rocketwake/
```

On the VPS:

```bash
cd /opt/rocketwake
cp .env.example .env          # then edit: paste your GOOGLE_CLIENT_ID
nano Caddyfile                # replace play.example.com with your domain
docker compose up -d --build
```

That's it. `https://play.yourdomain.com` is live with automatic TLS, and the
account DB (SQLite) lives on the `rw-data` volume.

## 4. Updates

```bash
rsync -a --exclude node_modules --exclude client/dist --exclude server/data \
  ./ root@YOUR_VPS_IP:/opt/rocketwake/
ssh root@YOUR_VPS_IP 'cd /opt/rocketwake && docker compose up -d --build'
```

## 5. Backups

Daily DB snapshot (keeps 14):

```bash
ssh root@YOUR_VPS_IP
docker compose exec game node scripts/backup.mjs
# cron it:
echo '0 5 * * * cd /opt/rocketwake && docker compose exec -T game node scripts/backup.mjs' | crontab -
```

Snapshots land inside the `rw-data` volume under `/data/backups`.

## 6. Reality checklist before inviting strangers

- [ ] Rename the ball in any store/marketing copy (no "Trionda"/FIFA references)
      and don't market as "Rocket League" — mechanics are fine, trade dress isn't.
- [ ] Your boat models + cover art licensed for commercial use.
- [ ] Real-money shop needs Stripe + a legal entity — the doubloon shop is
      earn-only until then, which is safe.
- [ ] The tailnet server (your Mac) keeps working exactly as before — this stack
      is a second, public home.
