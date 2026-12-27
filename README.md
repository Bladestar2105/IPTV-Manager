<!--
  Author: Bladestar2105
  License: MIT
-->
<div align="center">
  <img src="public/logo.svg" alt="IPTV-Manager Logo" width="120" />
  <h1>IPTV-Manager</h1>
  <p>Organize channels, movies and series into personal playlists and keep your TV guide in sync.</p>
  <p>
    <a href="#screenshots">Screenshots</a> ·
    <a href="#using-docker-compose-or-portainer">Docker</a> ·
    <a href="#automated-installation">Debian / Ubuntu</a> ·
    <a href="#first-time-setup">First login</a> ·
    <a href="docs/CONFIGURATION.md">Configuration</a> ·
    <a href="docs/API_REFERENCE.md">API</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT license"></a>
</div>

> [!NOTE]
> IPTV-Manager is an educational project. It includes no channels or subscriptions.
> Connect a service you have permission to use.

## Getting started

| Choose your setup | What you need |
| --- | --- |
| [Docker Compose or Portainer](#using-docker-compose-or-portainer) · recommended | Docker and persistent storage for `/data`. The standard stack includes the application and FFmpeg. |
| [Debian or Ubuntu](#automated-installation) | A new installation with systemd. For an existing installation use [the updater](#automated-updates). |
| [Development](#manual-installation-development) | Node.js 24 or later, npm 10 or later and FFmpeg. SQLite is included. |
| [Proxmox LXC](#proxmox-lxc-installation) · experimental | An unprivileged container with nesting enabled. Verification on a real Proxmox host is pending. |

### First Time Setup

1. Open the Web UI at your server address and sign in as **`admin`**.
   With Docker, use the password you supplied as `INITIAL_ADMIN_PASSWORD`.
   If you left it unset, the server prints a generated password once at first
   startup. Check `docker compose logs iptv-manager` privately or open the
   container logs in Portainer. The Debian/Ubuntu installer prints the initial
   password and stores it in `/opt/iptv-manager/.env`.
2. **Change the initial password.** Create a separate user for playback.
3. Add a provider, synchronize its catalog and assign channels to that user's
   categories. Open the web player to check playback and programme listings.

### Production Deployment

Serve the Web UI over HTTPS. Set `NODE_ENV=production` and configure the
[trusted proxy and player cookie](docs/CONFIGURATION.md#https-and-player-sessions).
The player sets `Secure` when Express recognizes HTTPS. Production mode alone
does not enable this attribute.

| Network | Compose setup |
| --- | --- |
| Trusted LAN | The default publishes port 3000 on all IPv4 interfaces. Restrict access to trusted clients. |
| Reverse proxy on the same host | Set `IPTV_BIND_ADDRESS=127.0.0.1` in the Compose project’s `.env` before starting. Configure the actual proxy address in the service’s `TRUST_PROXY` setting. |
| Reverse proxy in Docker | Use a shared private network, remove the host port mapping and trust only the proxy peer. |

## Features

| Area | What you can do |
| --- | --- |
| Catalogs | Import M3U and Xtream sources, map categories and schedule hourly, daily or weekly updates. Pool accounts to distribute streams and switch when capacity runs out. |
| Users | Set connection limits, restrict provider details separately from list editing, drag channels into categories and manage backups or password-protected exports. |
| TV guide | Refresh EPG sources, match channel names and see the current programme in both the timeline and the player. |
| Playback | Watch live TV, catch-up, movies and series. Export M3U playlists, create expiring share links or use [HDHomeRun](#hdhomerun-emulation) and [experimental Stalker/MAG](#stalkermag-experimental). |
| Access controls | Configure IP rules, rate limits and regional restrictions. The server validates upstream addresses and uses JWT sessions and Helmet security headers. |
| Operations | Use multiple workers, run EPG mapping in worker threads and optionally track active streams across instances with Redis. |
| [Experimental AI](docs/AI_INTEGRATION.md) | Review duplicates, organize lists and match guide data through an API or a personal ChatGPT connection. AI is off by default. Preview and confirm edits before applying them. |

Catalog sync can use **Backup URLs** for the same provider account.
For a permanent address change, confirm **Bulk Provider URL Update** only
when the catalog and episode IDs remain the same. This preserves cached
series. Large libraries fill over several syncs according to the
[background episode limits](docs/CONFIGURATION.md#background-episode-downloads).

The interface supports English, German, French and Greek. Basic region locking
uses the bundled database. To refresh it, add a [MaxMind license key](https://support.maxmind.com/hc/en-us/articles/4407111582235-Generate-a-License-Key)
in **Security**. Manager checks for changed data at startup.

## 🐳 Docker Installation (Recommended)

### Using Docker Compose or Portainer

The [standard Compose file](docker-compose.yml) runs one service with FFmpeg
and local SQLite storage. It includes the web UI, the player and the API.
Redis is optional. The standard Docker security profiles support AI API
connections. Personal ChatGPT connections require the [separate overlay](#personal-chatgpt-in-docker).

#### Portainer · Docker Standalone

For a **new installation**, choose **Stacks → Add stack**, enter
`iptv-manager` and select **Web editor**. Paste this stack. The only change
from the repository file is the absolute data directory on the Docker host.

```yaml
services:
  iptv-manager:
    image: ghcr.io/bladestar2105/iptv-manager:latest
    container_name: iptv-manager
    restart: unless-stopped
    stop_grace_period: 90s
    ports:
      - "${IPTV_BIND_ADDRESS:-0.0.0.0}:3000:3000"
    volumes:
      - /opt/iptv-manager/data:/data
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "5"
    environment:
      - DATA_DIR=/data
      - NODE_ENV=production
      - AI_CODEX_ENABLED=false
```

1. Choose a dedicated, writable directory on the **Docker host**. Change
   only the left side of the mount if needed. The container stores its
   databases, encryption key and signing secret under `/data`.
2. The default publishes port 3000 on every IPv4 interface. For a trusted
   LAN, set `IPTV_BIND_ADDRESS` under **Environment variables** to the host's
   LAN address. For a reverse proxy on the same host, use `127.0.0.1` and
   follow the [proxy settings](docs/CONFIGURATION.md#https-and-player-sessions).
   To change the host port to 8080, use `"${IPTV_BIND_ADDRESS:-0.0.0.0}:8080:3000"`.
3. Optional server settings must be passed into the service. For example,
   add `- INITIAL_ADMIN_PASSWORD=${INITIAL_ADMIN_PASSWORD}` under
   `environment` and define that variable in Portainer **before the first
   deployment**. It cannot reset an existing administrator. The same pattern
   works for `TRUST_PROXY` and `CLUSTER_WORKERS`. Leave HDHomeRun discovery
   off for the default Docker bridge and use the manual device URLs.
4. Click **Deploy the stack**. Check **Containers → iptv-manager → Logs**,
   open `http://<docker-host>:3000` on your trusted LAN and complete
   [First Time Setup](#first-time-setup). Use HTTPS for remote access.

#### Docker Compose on the command line

```bash
mkdir -p iptv-manager && cd iptv-manager
curl -fsSL https://raw.githubusercontent.com/Bladestar2105/IPTV-Manager/main/docker-compose.yml -o docker-compose.yml
docker compose config --quiet
docker compose up -d
```

This file stores data in `./data` beside `docker-compose.yml`. On the Docker
host, open [localhost:3000](http://localhost:3000) and follow
[First Time Setup](#first-time-setup).

#### Updating an existing stack

**Keep the existing source of the `/data` mount**, including a named volume
if you already use one. Switching to an empty directory starts a fresh
installation. Back up the full data directory with the service stopped and
preserve any external keys, ports, network settings and security profiles.

- **Portainer Web editor** — Open **Stacks → iptv-manager → Editor**,
  compare with the current stack above and choose **Update the stack**.
  Enable the image re-pull option when updating a moving tag. For stacks
  deployed from Git, update the source file and use **Pull and redeploy**.
- **Compose** — From the existing project directory, run `docker compose pull`
  followed by `docker compose up -d`. Check the logs and confirm that the
  previous users and channels are present.

The default `:latest` follows builds from `main`. Use `:Stable-Latest` for
the most recent published stable release, or pin the exact tag from
[Releases](https://github.com/Bladestar2105/IPTV-Manager/releases).
Pulling an image leaves the stack definition unchanged.

If a standard stack reports `opening seccomp profile ... no such file or directory`,
remove the optional ChatGPT `security_opt` block, set `AI_CODEX_ENABLED=false`
and update the stack with the existing data mount. Keep unrelated security
settings intact. To use personal ChatGPT connections, install the profiles below.

See [Portainer stack creation](https://docs.portainer.io/user/docker/stacks/add),
[updating a stack](https://docs.portainer.io/user/docker/stacks/edit) and
[Docker bind mounts](https://docs.docker.com/engine/storage/bind-mounts/).

### Personal ChatGPT in Docker
The image already includes the pinned ChatGPT runtime. Its restricted sandbox
also needs a seccomp file accessible to **the process running Compose** and,
on AppArmor hosts, a profile loaded **on the Docker host**. Docker applies these
before starting the container, so putting them inside the image cannot install
them. This optional setup requires host administrator access; Portainer Web
Editor alone is not sufficient. API connections do not need this setup.

From the directory containing `docker-compose.yml`, download the optional overlay
and profiles:

```bash
mkdir -p docker
base=https://raw.githubusercontent.com/Bladestar2105/IPTV-Manager/main
curl -fsSL "$base/docker-compose.chatgpt.yml" -o docker-compose.chatgpt.yml
curl -fsSL "$base/docker/ai-seccomp.json" -o docker/ai-seccomp.json
curl -fsSL "$base/docker/ai-apparmor" -o docker/ai-apparmor
```

On a Docker host with AppArmor (`docker info` lists it under Security Options),
install and load the named profile **on that Linux host** before starting:

```bash
sudo install -o root -g root -m 0644 docker/ai-apparmor /etc/apparmor.d/iptv-manager-ai
sudo apparmor_parser -r -W /etc/apparmor.d/iptv-manager-ai
```

Keep the host's AppArmor boot service enabled so the installed profile is loaded
again before Docker restarts containers after a reboot.

On a host without AppArmor, remove only `apparmor=iptv-manager-ai` from
`security_opt` in `docker-compose.chatgpt.yml`; keep `seccomp=./docker/ai-seccomp.json`. Do not disable
another host security module. For a remote daemon or a Docker VM, loading a
profile on the client computer is not sufficient.

```bash
docker compose -f docker-compose.yml -f docker-compose.chatgpt.yml up -d
docker compose exec -T --user app iptv-manager node scripts/check-ai-runtime.mjs
```

Access `http://localhost:3000`. The check must pass before testing a ChatGPT
link. It makes no sign-in or model request. Existing installations using personal
ChatGPT connections must retain their sandbox profiles and enable this overlay
when updating. See [configuration](docs/CONFIGURATION.md#ai-installation-verification).

The Docker image starts Node directly. If you have a custom command override
using `npm start`, drop the override or use `node src/server.js`. The runtime
image omits npm and npx. Bare-metal commands are unchanged.

## 🔧 Bare Metal / Manual Installation (Debian/Ubuntu)

The installer sets up a dedicated service account and runs IPTV-Manager under systemd.

### Automated Installation
To install IPTV-Manager as a background systemd service, run the following command as `root`:
```bash
curl -fsSL https://raw.githubusercontent.com/Bladestar2105/IPTV-Manager/main/scripts/install.sh -o install.sh
chmod +x install.sh
sudo ./install.sh
```

### Automated Updates
To update an existing automated installation, refresh the updater first, then run it:
```bash
cd /opt/iptv-manager
updater="$(mktemp)"
curl -fsSL https://raw.githubusercontent.com/Bladestar2105/IPTV-Manager/main/scripts/update.sh -o "$updater" && sudo bash "$updater"
rm -f -- "$updater"
```

### Manual Installation (Development)
1.  Clone repo and enter it: `git clone https://github.com/Bladestar2105/IPTV-Manager.git && cd IPTV-Manager`
2.  Install [FFmpeg](https://ffmpeg.org/download.html) through your platform's package manager or a supported build. Keep it on `PATH` or set `FFMPEG_BIN`. Then run `npm ci`.
3.  On Debian/Ubuntu, provision the ChatGPT runtime: `sudo bash scripts/install-ai-runtime.sh`
4.  Configure: `cp .env.example .env` (edit as needed)
5.  As the non-root application user, run `npm run check:ai-runtime`, then `npm start`.

The automated installer and updater perform this provisioning and check for
you, preserving explicit disable settings. A failed ChatGPT preflight is printed
as a warning; API-key connections and the server remain usable.

Docker gets FFmpeg updates when the image is rebuilt. The Debian/Ubuntu
installer and updater use the system package repositories. For manual installs,
update FFmpeg through the same source you used to install it.

Runtime databases, secrets, uploads, and caches are stored under `DATA_DIR`.
Local runs use the repository root by default; the Docker example uses
`/data`. Set `REDIS_URL` to use Redis for active stream tracking across
workers or instances. Without Redis, the server uses the SQLite
`current_streams` table.

### Proxmox LXC Installation
For Proxmox VE users, you can easily deploy an LXC container running IPTV-Manager.
Run the following command directly on your **Proxmox Host Shell**:
```bash
curl -fsSL https://raw.githubusercontent.com/Bladestar2105/IPTV-Manager/main/scripts/proxmox.sh -o proxmox.sh
chmod +x proxmox.sh
./proxmox.sh
```

This uses an unprivileged LXC with nesting enabled and the same Debian/Ubuntu
installer. The container's real runtime preflight must pass; host LXC/AppArmor
restrictions can still require administrator configuration. Do not switch to a
privileged or unconfined container. Proxmox has not yet been verified on a real
test host; Docker and Ubuntu checks do not substitute for that acceptance test.

### AI setup after installation

The AI integration is **experimental**, including API and ChatGPT connections.
All paths use the same [AI setup](docs/AI_INTEGRATION.md): enable AI in the
administrator policy, allow the required users/functions, then enable personal
AI preferences. For API connections, configure the endpoint/key and test a
model. For ChatGPT, run the installation preflight first, then link your own
account in the Web UI and test a model. Runtime checks do not prove account
eligibility or a live model response.

For example, select a user and ask **“Erstelle eine Liste mit allen Fußball-Sendern”**.
The assistant can propose matching entries such as Sky Sport Bundesliga and
DAZN from that user's available catalog. Review the proposal, use **Select all
actions** or choose individual actions, then confirm. **Clear selection** clears
the checkboxes without applying changes.

## Development

| Check | Command |
| --- | --- |
| Lint application and test sources | `npm run lint` |
| Run the test suite | `npm test` |
| Run the build check | `npm run build` |
| Exercise the Web UI and player | `npm run test:playwright:smoke` |
| Exercise the AI interface with a simulated API | `npm run test:playwright:ai` |

See the [development guide](docs/DEVELOPMENT.md) for isolated test data,
Redis integration tests and browser prerequisites.

## Operations

### CORS Configuration

The server omits cross-origin permission headers by default. If a browser
player runs on another origin, list the exact allowed origins in
`ALLOWED_ORIGINS`, for example `https://player.example.com,https://guide.example.com`.
Avoid `*` in production. See [browser origins and request limits](docs/CONFIGURATION.md#browser-origins-and-request-limits).

### Rate Limit Tuning
Defaults are intentionally high enough for IPTV clients that make bursty
playlist, XMLTV, and Xtream API requests. They can still be tuned via
environment variables:

- `API_RATE_LIMIT_MAX` (default: `1000` per `60000` ms)
- `AUTH_RATE_LIMIT_MAX` (default: `100` per `900000` ms)
- `CLIENT_LOG_RATE_LIMIT_MAX` (default: `120` per `3600000` ms)

Each limit also has a matching `*_WINDOW_MS` variable documented in
`docs/CONFIGURATION.md`.

### Sign in to the Web Player

Choose **Login to Web Player** on the Manager sign-in page or bookmark
`/player-login.html`. Use a normal account with Web UI access and complete
two-factor authentication if prompted. For QR sign-in, scan the displayed
code or open `/player-login.html#approve` on your phone and type the code.
Check the Manager address, account, device name and matching code before
approving. Decline requests you did not start. Both browsers need the same
[HTTPS Manager address](docs/CONFIGURATION.md#https-and-player-sessions).

The player opens Live TV in the same tab. **Remember this device** is off by
default. **Logout** ends this device's session. To remove another device,
open **My devices** in Manager and revoke it there. The phone stays signed in.

On wide screens the channel list sits next to the video. On narrow screens
it sits below. Choose **Guide** to see the schedule and catch-up programmes,
then **Channels** to return to the list.

**Browser compatibility** defaults to **Off**. Try **Auto** for incompatible
live video or **Force compatible** to request H.264 and stereo AAC over HLS.
Select **Mobile (720p)** to reduce bandwidth. For audio problems alone, use
**Fix Audio (Transcode)** to keep the original video. Conversion adds delay
and requires server CPU. See [profiles and limits](docs/CONFIGURATION.md#live-video-conversion).

If the browser blocks autoplay, tap **Play**. A converted stream that has
not started playing within 20 seconds of receiving the playlist is stopped
to release its encoder. Choose **Retry** to start a new session.

### Stream Session Cleanup (Live / VOD / Series / Catch-up)
To prevent stale sessions from blocking new playback with false `Max connections reached` / `HTTP 403` responses, stream session cleanup is applied across **Live TV, Movies, Series, and Catch-up**.

User and provider capacity are reserved atomically in SQLite or Redis. When a
stream belongs to another worker, Manager asks its owner to close the resource
and waits for acknowledgement before freeing capacity. An unreachable remote
owner retains its slot rather than allowing an unconfirmed replacement.
Each signed-in Web Player device counts separately even when two devices
share a network and watch the same channel. Switching channels or logging
out on one device leaves the other playing. One video conversion per user
is allowed, regardless of the connection limit.

The web player offers **Load more** for live, movie and series catalogs.
It loads each catalog when its tab is first opened, then reuses it. Series are
shown as folders; their episodes load when opened, so the default live list
does not wait for the entire series catalog to expand.

Optional tuning via environment variables:

- `STREAM_MAX_AGE_MS` (default: `86400000` = 24h)  
  Hard safety cap for a single session age. Very old orphan sessions are removed before limit checks.
- `STREAM_INACTIVITY_TIMEOUT_MS` (default: `120000` = 2 minutes)  
  Inactivity expiry for stalled streams to prevent orphan sessions from blocking new playback.

For most deployments, keep the defaults unless you have a specific operational need.

## Screenshots

These screenshots use sample accounts, channels and guide data. Select an
image to see it at full size.

| Manage users and providers | Watch live TV |
|:---:|:---:|
| [![Manager dashboard with a user selected](docs/images/dashboard.png)](docs/images/dashboard.png) | [![Web player with channel list and current programmes](docs/images/web_player.png)](docs/images/web_player.png) |

### On a phone

| Organize channels | Choose a programme | Monitor streams |
|:---:|:---:|:---:|
| [![Channel editor with separate available and assigned lists](docs/images/mobile_channels.png)](docs/images/mobile_channels.png) | [![Mobile player above the channel list](docs/images/mobile_player.png)](docs/images/mobile_player.png) | [![System usage and active stream controls](docs/images/mobile_statistics.png)](docs/images/mobile_statistics.png) |

<details>
<summary>Accounts, providers and backups</summary>

| Sign in | Manage providers |
|:---:|:---:|
| [![Manager sign-in form](docs/images/login.png)](docs/images/login.png) | [![Provider connections for the selected user](docs/images/providers.png)](docs/images/providers.png) |
| **Category backups** | **Import and export** |
| [![Restore or delete a saved category backup](docs/images/backups.png)](docs/images/backups.png) | [![Import and export settings](docs/images/import_export.png)](docs/images/import_export.png) |
| **Security** | **Xtream credentials** |
| [![Security settings and IP controls](docs/images/security.png)](docs/images/security.png) | [![Client settings with a masked password](docs/images/xtream_view.png)](docs/images/xtream_view.png) |

</details>

<details>
<summary>Channel lists and programme guides</summary>

| Edit categories | Assign channels |
|:---:|:---:|
| [![Category editor](docs/images/categories.png)](docs/images/categories.png) | [![Available and assigned channels](docs/images/channels.png)](docs/images/channels.png) |
| **EPG sources** | **Browse the guide** |
| [![Configured guide sources](docs/images/epg_sources.png)](docs/images/epg_sources.png) | [![Browse channels from a guide source](docs/images/epg_browse.png)](docs/images/epg_browse.png) |
| **Map guide channels** | **Player guide** |
| [![Map provider channels to the programme guide](docs/images/epg_mapping.png)](docs/images/epg_mapping.png) | [![Programme timeline in the player](docs/images/player_guide.png)](docs/images/player_guide.png) |

</details>

<details>
<summary>Statistics and sync logs</summary>

| Active streams and channel views | Provider sync history |
|:---:|:---:|
| [![System usage, active sessions and most watched channels](docs/images/statistics.png)](docs/images/statistics.png) | [![Provider sync results with status and channel counts](docs/images/sync_logs.png)](docs/images/sync_logs.png) |

</details>

## 📚 API Overview

See the [API reference](docs/API_REFERENCE.md) for the full route inventory.

### Main Endpoint Groups
- **Auth**: login, token verification, OTP, password changes, player tokens
- **Users**: user CRUD, clone/copy settings, user backups
- **Providers**: provider CRUD, sync, channel/category import
- **Categories**: category/channel assignment, reorder, bulk actions, mappings
- **EPG**: source management, schedule browsing, mapping, auto matching
- **System**: settings, security, import/export, sync config, statistics
- **Shares**: authenticated share management and public short links

### Xtream Codes / Player API
- `GET /player_api.php`: Auth & Metadata
- `GET /player_api.php?action=get_live_categories`
- `GET /player_api.php?action=get_live_streams&category_id=<id>`: Category-scoped live streams
- `GET /player_api.php?action=get_vod_categories`
- `GET /player_api.php?action=get_vod_streams&category_id=<id>`: Category-scoped VOD
- `GET /player_api.php?action=get_series_categories`
- `GET /player_api.php?action=get_series&category_id=<id>`: Category-scoped series
- `GET /player_api.php?action=get_short_epg&stream_id=<id>&limit=<n>`: Short stream EPG
- `GET /player_api.php?action=get_simple_date_table&stream_id=<id>`: Full stream EPG
- `GET /player_api.php?action=get_simple_data_table&stream_id=<id>`: Full stream EPG compatibility alias
- `GET /player_api.php?action=get_epg_batch&stream_ids=<ids>&date=<YYYY-MM-DD>`: Batched Xtream EPG listings
- `GET /live/:user/:pass/:id.ts`: Live Stream
- `GET /movie/:user/:pass/:id.ext`: Movie Stream
- `GET /series/:user/:pass/:id.ext`: Series Stream
- VOD track metadata: append `tracks=true`; VOD audio selection uses
  `audio_track=<index>`; VOD subtitles use `subtitle_track=<index>&subtitle_format=vtt`.
- `GET /xmltv.php`: XMLTV EPG with exact transfer and decoded byte counts.
  Request gzip with `Accept-Encoding: gzip` or `?gzip=1`. See
  [XMLTV response headers](docs/API_REFERENCE.md#xtream-and-player-compatibility).

### Share + Companion App Integration
[Integrate shared playlists and guide data](docs/SHARE_COMPANION_INTEGRATION.md) with an Xtream or M3U client.

### Stalker/MAG (Experimental)
- This is a full experimental software-client portal covering live TV, movies,
  synchronized series episodes, radio, EPG, and EPG-backed catch-up. It does
  not claim compatibility with hardware MAG devices.
- Register one or more MAC addresses in the selected user's **Stalker/MAG** tab.
- Configure the client with the canonical portal URL
  `http(s)://your-server/stalker_portal/c/`. Compatible clients derive the API
  endpoint `http(s)://your-server/stalker_portal/server/load.php` from it.
- Simple/legacy clients may continue to use `http(s)://your-server/c/` and
  `/portal.php`; the existing compatibility aliases remain available.
- An optional 4–8 digit parental PIN can be set per device. It is encrypted at
  rest and delivered only in that device's authenticated profile; when absent,
  the profile returns an empty parental PIN. Bulk channel lists exclude adult
  categories, while an authenticated session can explicitly request an adult
  category. This is client-side Stalker parental control: the server does not
  challenge every adult `create_link` request with the PIN.
- The portal serves live TV with EPG, movies, series episodes synchronized in
  the background or fetched when a series is opened,
  radio categories, and EPG-backed catch-up through the existing authenticated
  stream proxies.
- Bulk EPG responses clamp the requested period to 168 hours, return at most
  500 programmes per channel and 20,000 programmes overall, and preserve empty
  arrays for channels without returned rows. Click-through catch-up playback
  has been validated with OTT Navigator 1.7.4.1 on Android 16 through the
  authenticated IPTV-Manager timeshift proxy.
- Radio categories can be created or imported from a provider's live categories;
  Xtream has no separate standard radio stream type.
  MP3/AAC sources pass through directly; transport-stream radio is transcoded
  to MP3 for software clients. A hardware-specific MAG portal UI is not included.

### HDHomeRun Emulation

Enable HDHomeRun for a user, then copy the complete device URL from the
HDHomeRun tab into a client that accepts a URL with a path. Treat this URL as
a password. Clients that only accept a host and port or require hardware
discovery cannot select a user on a shared port.

Automatic announcements are off by default, including after an upgrade.
See [optional discovery on a trusted LAN](docs/CONFIGURATION.md#hdhomerun-discovery)
to advertise one account or revoke a previously announced URL.

- `GET /hdhr/:token/discover.json`
- `GET /hdhr/:token/lineup.json`
- `GET /hdhr/:token/auto/v:channelId`

## 📄 License

[MIT License](LICENSE)
