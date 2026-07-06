# Rocket Wake on Replit — full runbook

## First-time setup (~10 min)

1. **Import**: Replit → Create Repl → *Import from GitHub* → `JENW1N/rocket-wake`.
   The `.replit` file configures the run/build commands automatically.
2. **Object Storage** (this is what makes stats survive): in the workspace left
   sidebar open the **Object Storage** tool → create the default bucket. Done —
   the server detects Replit and syncs `rocketwake.db` there automatically
   (restore on boot, snapshot every 5 minutes and on every shutdown/redeploy).
3. **Secrets** (padlock icon): add
   - `GOOGLE_CLIENT_ID` — from GOOGLE-SETUP.md
   - `ADMIN_TOKEN` — anything long and random (your /admin dashboard password)
4. **Deploy**: Deploy button → **Reserved VM** → *always on*. Never pick
   Autoscale — it sleeps mid-match and splits matchmaking across copies.
5. **Domain**: Deployment → Settings → *Link a domain* (or use the free
   `…replit.app` one). Add whichever you use to your Google OAuth **Authorized
   JavaScript origins** (https, no trailing slash) — that's what makes Google
   login work.

## Shipping an update (the loop)

Replit does NOT auto-deploy on git push. The loop is:

1. Push to GitHub (Claude does this after each version).
2. Open the Repl → Git pane → **Pull**.
3. Deployments tab → **Redeploy**.

~30 seconds of clicking. Stats survive the redeploy because of the Object
Storage sync — the fresh VM pulls the latest snapshot on boot.

## Verifying stats survived

After any redeploy, open `https://YOUR-URL/admin?token=…` — the ACCOUNTS /
MATCHES SAVED / DOUBLOONS HELD cards should show the same numbers as before
the redeploy. The server log also prints `[cloudsync] restored rocketwake.db…`
on boot.

## Costs / gotchas

- Reserved VM burns credits ~24/7; check your plan's included amount.
- Worst-case data loss window is one snapshot interval (5 min) if the VM is
  hard-killed; normal redeploys upload a final snapshot on SIGTERM first.
- The Umami analytics stack (docker-compose) does NOT run on Replit — use the
  built-in /admin Command Deck there, or host Umami elsewhere later.
