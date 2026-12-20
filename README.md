# HALO BassiNest web remote

A self-hosted web page for the HALO BassiNest Smart Swivel Sleeper, ported from the Home Assistant integration [costajohnt/ha-halo-bassinest](https://github.com/costajohnt/ha-halo-bassinest). It runs as one Docker container on any machine that runs Docker: a home server, NAS, Raspberry Pi, or an always-on Mac or PC. You open it on your phone over Tailscale, and it can be added to your Home Screen like an app.

Unofficial. The protocol comes from HALO's Android app (1.0.7), so a HALO app or server update can break it without warning. Not affiliated with HALO Innovations.

## What it does

It offers everything the HALO app can control:

- rocking and vibration (Low/High, with a timer)
- sound (tone, volume, timer)
- the night, floor and back lights (25–100%, with a timer)
- the master timer
- soothing presets, AutoSoothe and cry sensitivity
- Turn everything off
- **Soothe 2h (low)**

Anyone can sign in with their own HALO app login, so one server can be shared with family or friends. Each account gets its own bassinets and its own Soothe safety stop. The server keeps one connection to HALO open per account, so the page updates live. It re-reads the bassinet's state 1 second after each command and every 60 seconds, because HALO doesn't push those changes.

## Accounts and passwords

- **Your HALO login is your sign-in.** The server checks it with HALO and then keeps you signed in on that device for 30 days.
- **The server stores each HALO password, encrypted with AES-256-GCM, in `accounts.json` in the data volume.** It has to: HALO has no way to renew a session, so the server logs in again about once an hour. Without the password it couldn't stay connected or send the safety stop while the page is closed.
- **The encryption key is generated in the data volume by default.** That protects a copied `accounts.json` on its own, but not someone with access to the whole volume. To keep the key elsewhere, set `ENCRYPTION_KEY` in `.env`. Changing the key later means everyone signs in again.
- **Signing out deletes that HALO login from the server.** If a Soothe safety stop is still pending, the login is kept until the stop is done, then deleted.
- **`ALLOWED_EMAILS` limits which HALO accounts can sign in.** Set it if anyone besides you can reach the server.
- **Too many wrong passwords block sign-in from that address.** After 5 failures, it's blocked for 15 minutes.

Whoever runs the server can get at the HALO passwords stored on it, so only let people sign in who trust you with theirs.

## Safety

This page can start motion on an infant sleeper, the same as the HALO app.

- **Soothe 2h (low)** starts the lowest rocking and vibration on the bassinet's own 2-hour timer, so it stops even if the server or your network is down. It won't start while anything is already moving, so it can't extend a session.
- 5 minutes after Soothe should have ended, the server sends a stop if motion is still running. That deadline is saved in the container's data volume, so it survives a restart.
- Values outside the HALO app's ranges are refused before they're sent.
- **Don't expose this to the internet.** Reach it over Tailscale, and don't port-forward it on your router. To share it, use Tailscale's device sharing to share the machine with other people's Tailscale accounts.

## Docker image

Every push to `main` runs the tests and then publishes a ready-made image for Intel/AMD and ARM machines:

```
ghcr.io/robertaidenschofield/halobassibest:latest
```

Version tags like `v1.0.0` also publish `:1.0.0`. The workflow is in `.github/workflows/docker.yml`.

## Set up

You need a machine that stays on and runs Docker with Docker Compose. Intel/AMD and ARM (64-bit) both work. It needs outbound access to `sleepsure.halosleep.com` on ports 7096 and 7098.

1. **Make a folder** with `compose.yaml` from this repository and a `.env` file:

   ```
   mkdir halo-remote && cd halo-remote
   curl -O https://raw.githubusercontent.com/RobertAidenSchofield/Halobassibest/main/compose.yaml
   curl -o .env https://raw.githubusercontent.com/RobertAidenSchofield/Halobassibest/main/.env.example
   ```

   Everything in `.env` is optional, but consider setting `ALLOWED_EMAILS`.
2. **Start it:**

   ```
   docker compose up -d
   docker compose logs -f     # look for "HALO remote on http://0.0.0.0:8080"
   ```

3. **Set up Tailscale.** Install Tailscale on that machine and on your phone, signed in to the same account.
4. **Open it on your phone.** With Tailscale on, go to `http://<machine-tailscale-name>:8080` and sign in with your HALO app login. Tip: invite a second account to the bassinet in the HALO app and use that one here. In Safari, tap **Share → Add to Home Screen**.

**Updating:**

```
docker compose pull && docker compose up -d
```

Your accounts are kept in the `halo-data` volume.

**Building from source** instead of pulling the image, from a clone of this repository:

```
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

**Without Compose:**

```
docker run -d --name halo-remote --restart unless-stopped -p 8080:8080 \
  --env-file .env -v halo-data:/data ghcr.io/robertaidenschofield/halobassibest:latest
```

**NAS and server dashboards** that take a compose file, such as Synology Container Manager, Portainer, Unraid or TrueNAS, can use `compose.yaml` as it is. Put it and `.env` in a folder and create a project or stack from it.

## Run it without Docker

```
npm install
cp .env.example .env   # optional settings
node --env-file=.env src/index.js
```

## Tests

```
npm install
npm test
```

The tests run the client against a local fake HALO cloud in `test/fake-halo.js`. They cover:

- login and token handling
- the snapshot
- the exact command payloads
- range checks
- the Soothe guard and the backstop stop, including one carried across a restart
- reconnecting
- sign-in, encrypted storage, `ALLOWED_EMAILS`, the sign-in block, sign-out during a Soothe
- the command API

Never point the tests at the real cloud or a real bassinet.

## How it's built

| File | What it is |
|---|---|
| `src/halo.js` | The HALO client, a line-by-line port of `api.py`: REST login, socket.io connection, state, commands, Soothe and the backstop |
| `src/accounts.js` | One HALO client per signed-in account; encrypted password storage |
| `src/server.js` | Built-in `node:http` server: HALO sign-in, signed session cookie, live state via Server-Sent Events, `POST /api/command` |
| `src/index.js` | Reads `.env`, wires them together |
| `public/` | The phone page: plain HTML, CSS and JavaScript, no framework |

The only runtime dependency is `socket.io-client`.

## License

MIT. Based on [ha-halo-bassinest](https://github.com/costajohnt/ha-halo-bassinest) by John Costa (MIT); its copyright notice is kept in `LICENSE`.
