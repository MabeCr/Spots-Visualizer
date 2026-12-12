# Spots-Visualizer

A visualization of amateur radio spots from different sources (POTA and SOTA). A poller archives every
spot it sees into SQLite, and a small web page lets you scrub through any archived day on a map to see
who was on the air.

Neither POTA nor SOTA keeps spot history you can query, so the archive only goes back to the day the
poller first ran.

## Parts

| File | What it does |
|---|---|
| `poller.js` | Polls both feeds every 2 minutes and appends new spots to `spots.db`. |
| `server.js` | Serves the map page and a read-only JSON API over `spots.db`. |
| `public/index.html`, `public/source.js` | The map, day picker, time slider, play button and filters (Leaflet is bundled in `public/vendor`). The page reads from `server.js` when it is there, and from static day files (`data/`) when it is not, such as on GitHub Pages. |
| `export.js` | Writes `spots.db` out as one text file per UTC day plus an index, for the `data` branch. |
| `check.js` | Prints what is in the database. |
| `deploy/` | systemd units and installer for a Raspberry Pi, and `sync-data.sh`, which pushes the archive to GitHub. |
| `.github/workflows/pages.yml` | Publishes the viewer and the archive to GitHub Pages. |

Needs **Node 22.13 or newer**. There is nothing to `npm install`: it uses the built-in `fetch` and
`node:sqlite`.

## Run it on any computer

```
npm run poll       # leave this running to collect spots
npm run serve      # in a second terminal, then open http://localhost:3000
npm run check      # what is in the database so far
npm test
```

`spots.db` is created next to the code. Use `--db path` (or the `SPOTS_DB` environment variable) on
every command to put it somewhere else.

## Run it on a Raspberry Pi

Designed for a Raspberry Pi 4 running 64-bit Raspberry Pi OS (the code is plain Node with no native
modules, but the installer and services have not yet been run on real Pi hardware). Everything below
assumes the Pi is on your home network and reachable by hostname or IP.

1. **Install Node 22 or newer.** The `nodejs` package in Raspberry Pi OS's own repositories is typically
   older than 22.13, and `node:sqlite` will not load on an older Node. Use
   [NodeSource](https://github.com/nodesource/distributions), or nvm or fnm. Check with `node -v`.
2. **Get the code.**
   ```
   git clone https://github.com/MabeCr/Spots-Visualizer.git
   cd Spots-Visualizer
   ```
3. **Install the services.** Run this as your normal user (it asks for `sudo` itself):
   ```
   bash deploy/install-pi.sh
   ```
   This writes two systemd services, `spotscrub-poller` and `spotscrub-server`, using your username, this
   folder and the `node` binary it finds, then enables them so they start on every boot. Use `--port 8080`
   to serve the viewer on a different port.
4. **Open the viewer** from any device on the network at `http://<pi-hostname>.local:3000`. It shows
   "No spots yet" until the poller has stored its first pass, which takes a few seconds.

Day to day:

```
journalctl -u spotscrub-poller -f     # watch it collect
journalctl -u spotscrub-server -f
sudo systemctl restart spotscrub-poller
npm run check                         # counts, and how many SOTA spots have map positions
bash deploy/install-pi.sh --uninstall # remove the services (spots.db is kept)
```

To update: `git pull`, then `sudo systemctl restart spotscrub-poller spotscrub-server`. If you change
Node versions or move the folder, run the installer again.

### Things to know on a Pi

- **Network exposure.** The service listens on all interfaces so other devices can reach it, and there
  is no login. Keep it on your home network; do not port-forward it to the internet. Running
  `node server.js` by hand listens on this machine only unless you pass `--host 0.0.0.0`.
- **SD card and database size.** Each spot stores its original JSON for a month by default
  (`--keep-raw-days`, 0 keeps it forever), after which only the parsed columns remain. Check
  `ls -lh spots.db` after a day or two to see your growth rate. If the file gets large, move it to a USB
  drive and set `SPOTS_DB=/path/to/spots.db` for both services (for example with
  `sudo systemctl edit spotscrub-poller`, adding an `[Service]` section with `Environment=SPOTS_DB=...`).
- **Clock.** The Pi has no battery-backed clock, so it relies on network time after boot. Raspberry Pi OS
  does this by default.
- **The map needs internet on the viewing device.** Leaflet is served from the Pi, but map tiles come from
  OpenStreetMap's public servers, which expect light use.

## Publish the archive to GitHub

The Pi keeps polling every 2 minutes. Once an hour it can also export the archive and push it to a `data`
branch of this repo, so the long-term copy lives on GitHub (a backup if the SD card dies) and GitHub Pages
can show it from anywhere.

- **What gets pushed:** one file per UTC day, `data/2026/12/2026-12-12.jsonl` (one spot per line, parsed
  fields only), plus `data/index.json`. The branch is an orphan with no shared history with `main`. Files
  only grow at the end while their day is current, and nothing is committed when nothing changed.
- **Size:** a day should be on the order of a megabyte of text, and much less once git compresses it, but
  that is an estimate. After a few days, check the real numbers. If the branch ever gets unwieldy, squash it
  or start a new repo per year, because git keeps history forever.
- **Public or private:** a public repo makes the archive public. These are already public spots.

### Give the Pi permission to push

The Pi needs credentials that work without a prompt. The simplest is an SSH deploy key:

```
ssh-keygen -t ed25519 -f ~/.ssh/spotscrub_deploy -N ""
cat ~/.ssh/spotscrub_deploy.pub          # copy this
```

1. On GitHub: this repo, **Settings > Deploy keys > Add deploy key**, paste the key, and tick **Allow write access**.
2. Tell ssh to use it, by adding this to `~/.ssh/config` on the Pi:
   ```
   Host github.com
     IdentityFile ~/.ssh/spotscrub_deploy
     IdentitiesOnly yes
   ```
3. Switch the repo's remote to SSH: `git remote set-url origin git@github.com:MabeCr/Spots-Visualizer.git`

A deploy key can write to the whole repo, not just the `data` branch. An alternative is a fine-grained
personal access token limited to this one repository with **Contents: read and write**, stored with
`git config --global credential.helper store`.

### Try it, then turn on the hourly timer

```
bash deploy/sync-data.sh              # first run creates the data branch and pushes everything
bash deploy/install-pi.sh --sync      # adds a timer that does this at five past every hour
```

Look at the branch on GitHub to confirm it worked. Logs: `journalctl -u spotscrub-sync`; run one now with
`sudo systemctl start spotscrub-sync.service`.

### Show it on GitHub Pages

1. Merge this into `main` (scheduled workflows only run from the default branch).
2. **Settings > Pages > Build and deployment > Source: GitHub Actions.** (Pages for a private repository
   needs a paid GitHub plan.)
3. **Actions > Publish viewer to GitHub Pages > Run workflow** once. The address is shown on the run and
   under Settings > Pages.

The workflow combines `public/` from `main` with the day files from the `data` branch. It runs when
`main` changes and once an hour at :20, a few minutes after the Pi's push, so the site is up to about an
hour behind. The page has no server there, so it loads the day files directly and does the time window
in your browser.

To look at the archive on your own computer the same way, copy `data/` from a checkout of the `data`
branch into `public/data/` (that folder is git-ignored) and serve `public/` with any static file server.

## Configuration

| Setting | Poller | Server |
|---|---|---|
| Database path | `--db`, `SPOTS_DB` | `--db`, `SPOTS_DB` |
| Poll interval (seconds, minimum 60) | `--interval` (default 120) | |
| Raw JSON retention (days, 0 = forever) | `--keep-raw-days` (default 30) | |
| Listen address and port | | `--host` (default 127.0.0.1), `--port` (default 3000), or `HOST`, `PORT` |

Run `node poller.js --help` for the full list.

## Data sources

- POTA: `https://api.pota.app/spot/activator`
- SOTA spots: `https://api-db2.sota.org.uk/api` (the older `api2` host is deprecated). Read the terms at
  https://api-db2.sota.org.uk/docs.
- SOTA summit coordinates: SOTA's daily summit list, `https://storage.sota.org.uk/summitslist.csv`,
  loaded into the `summits` table and refreshed weekly.
