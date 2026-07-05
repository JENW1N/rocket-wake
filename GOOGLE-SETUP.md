# Google Sign-In — one-time console setup (~10 minutes)

The game is already wired: paste one Client ID into `.env` and the "Sign in
with Google" button appears, new signups become Google-only, and stats save to
Google-backed accounts. Only you can do this part (it's your Google account).

## Steps

1. Go to <https://console.cloud.google.com/> (sign in as bottybo21@gmail.com or
   whichever account should own the game).
2. Top bar → project picker → **New project** → name it `Rocket Wake` → Create.
3. Left menu → **APIs & Services → OAuth consent screen**:
   - User type: **External** → Create.
   - App name `Rocket Wake`, support email = your email, developer email = your
     email. Everything else can stay empty. Save through the steps.
   - Under **Audience**, click **Publish app** (otherwise only test users can
     sign in).
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**, name `Rocket Wake Web`.
   - **Authorized JavaScript origins** — add every origin the game is served from:
     - `https://play.yourdomain.com`   (the live site, once you have it)
     - `http://localhost:3000`         (playing on your own Mac)
     - `http://localhost:5173`         (vite dev)
   - No redirect URIs needed (the game uses the popup/button flow).
   - Create → copy the **Client ID** (looks like `1234…apps.googleusercontent.com`).
5. Paste it:
   - VPS: `GOOGLE_CLIENT_ID=…` in `/opt/rocketwake/.env`, then
     `docker compose up -d`.
   - Your Mac (to test locally): start the server with
     `GOOGLE_CLIENT_ID=… node server/index.js` and open `http://localhost:3000`.

## Gotchas worth knowing

- Google only accepts `localhost` and real domains as origins — **your tailnet
  IP (100.x.x.x) can't Google-login**. Friends on the tailnet keep playing as
  guests or with their existing passwords; Google login shines on the public
  domain.
- Existing name+password accounts keep working forever; only NEW registrations
  become Google-only once the client id is set.
- The server verifies every token's signature and audience — nobody can fake a
  login by sending a random token.
