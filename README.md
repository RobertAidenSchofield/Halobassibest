# HALO BassiNest web remote

A self-hosted web page for the HALO BassiNest Smart Swivel Sleeper, ported from the Home Assistant integration [costajohnt/ha-halo-bassinest](https://github.com/costajohnt/ha-halo-bassinest). It runs as one Docker container on any machine that runs Docker: a home server, NAS, Raspberry Pi, or an always-on Mac or PC. You open it on your phone, over Tailscale or at your own https:// address, and it can be added to your Home Screen like an app.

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

The site has its own accounts, by invitation, and each person connects their own HALO app login, so one server can be shared with family or friends. Each HALO account gets its own bassinets and its own Soothe safety stop. The server keeps one connection to HALO open per account, so the page updates live. It re-reads the bassinet's state 1 second after each command and every 60 seconds, because HALO doesn't push those changes.

## Accounts and passwords

There are two logins:

1. **Website login.** Lets you into this site at all. You make up the username and password.
2. **HALO login.** The one from the HALO app. You enter it once, after signing in to the website, and it stays connected until you disconnect it.

- **The first account** needs the setup code printed in the container's log, so nobody else can claim a new site. It's the admin.
- **Everyone else** needs an invite link, made by the admin under **More → Account and sign out**. A link works once, for 2 days. The admin can also reset passwords and remove people there.
- **Signing out** ends the website session on that device. HALO stays connected, so the Soothe safety stop keeps working.
- **Disconnecting HALO** deletes that HALO login from the server, unless someone else on the site uses the same one. If a Soothe safety stop is pending, it's kept until the stop is done.
- **Website passwords are stored as scrypt hashes.** Sessions last 30 days, and changing a password signs out your other devices.
- **HALO passwords are stored encrypted (AES-256-GCM)** in the data volume. The server needs them: HALO has no way to renew a session, so it logs in again about once an hour. The key is generated in the same volume unless you set `ENCRYPTION_KEY` in `.env`. Whoever runs the server can get at these passwords, so only invite people who trust you with theirs.
- **5 wrong passwords** block that address for 15 minutes.
- **Locked out?** Run `docker exec halo-remote node src/reset-password.js <username>` to get a link that sets a new password.

## Safety

This page can start motion on an infant sleeper, the same as the HALO app.

- **Soothe 2h (low)** starts the lowest rocking and vibration on the bassinet's own 2-hour timer, so it stops even if the server or your network is down. It won't start while anything is already moving, so it can't extend a session.
- 5 minutes after Soothe should have ended, the server sends a stop if motion is still running. That deadline is saved in the container's data volume, so it survives a restart.
- Values outside the HALO app's ranges are refused before they're sent.
- **Tailscale is the safest way to reach it**, because then nobody else can see the site at all. If you'd rather have a public address, follow [Public address](#public-address-reverse-proxy-and-ddns) below: https only, a long unique password, and never forward port 8080 itself.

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

   Everything in `.env` is optional.
2. **Start it:**

   ```
   docker compose up -d
   docker compose logs -f     # look for "HALO remote on http://0.0.0.0:8080"
   ```

3. **Create your account.** Open `http://<machine-ip>:8080` at home and enter the setup code from the log (the line that starts "First-time setup"). Then connect your HALO login. Tip: invite a second account to the bassinet in the HALO app and use that one here.
4. **Reach it from elsewhere**, either way:
   - **Tailscale:** install it on that machine and on your phone, then open `http://<machine-tailscale-name>:8080`.
   - **Your own address:** see [Public address](#public-address-reverse-proxy-and-ddns).

   In Safari, tap **Share → Add to Home Screen**.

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

## Public address (reverse proxy and DDNS)

Create your account first (step 3 above), so the site isn't waiting for setup when it goes public.

1. **DDNS name:** point a name such as `bassinet.example.com` at your home address.
2. **Router:** forward port 443 to the machine running the reverse proxy. Forward port 80 too if your certificate needs it. **Never forward 8080.**
3. **Reverse proxy:** send `https://bassinet.example.com` to `http://localhost:8080`, with a certificate for that name. It must pass on the `Host`, `X-Forwarded-For` and `X-Forwarded-Proto` headers.
4. **`.env`:** set `PUBLIC_URL=https://bassinet.example.com`, then run `docker compose up -d`.

**Synology DSM 7:**

- DDNS: **Control Panel → External Access → DDNS**. A Synology name (`you.synology.me`) also covers `bassinet.you.synology.me` if you get the wildcard certificate.
- Proxy: **Control Panel → Login Portal → Advanced → Reverse Proxy → Create**. Source: HTTPS, your hostname, port 443. Destination: HTTP, `localhost`, port 8080.
- Certificate: **Control Panel → Security → Certificate**. Get one from Let's Encrypt, then under **Settings** assign it to the hostname.

**Caddy** gets the certificate and sets the headers by itself:

```
bassinet.example.com {
    reverse_proxy localhost:8080
}
```

**Check it:** if five wrong passwords on your phone's mobile data also block sign-in from your home network, the proxy isn't passing on `X-Forwarded-For`.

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
- setup code, invites, website sessions, password resets, the sign-in block
- behaviour behind a reverse proxy, and requests from other websites
- encrypted storage, `ALLOWED_EMAILS`, disconnecting HALO during a Soothe
- the command API

Never point the tests at the real cloud or a real bassinet.

## How it's built

| File | What it is |
|---|---|
| `src/halo.js` | The HALO client, a line-by-line port of `api.py`: REST login, socket.io connection, state, commands, Soothe and the backstop |
| `src/users.js` | Website accounts, sessions, invites and password resets |
| `src/accounts.js` | One HALO client per linked HALO login; encrypted password storage |
| `src/server.js` | Built-in `node:http` server: website login, HALO linking, live state via Server-Sent Events, `POST /api/command` |
| `src/index.js` | Reads `.env`, wires them together |
| `public/` | The phone page: plain HTML, CSS and JavaScript, no framework |

The only runtime dependency is `socket.io-client`.

## License

MIT. Based on [ha-halo-bassinest](https://github.com/costajohnt/ha-halo-bassinest) by John Costa (MIT); its copyright notice is kept in `LICENSE`.
