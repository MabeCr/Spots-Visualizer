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
| `.github/workflows/pages.yml` | Optional: publishes a snapshot of the viewer and the archive to GitHub Pages when you run it. |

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
- **SD card writes and database size.** The poller writes each pass's new spots in a single transaction
  and runs SQLite with `synchronous=NORMAL`, which is the usual pairing with WAL. In a benchmark of 10,000
  spots that came to about 3 MB of writes per 1,000 spots, and a few dozen fsyncs in total (storing each spot
  on its own took about 19 MB per 1,000 spots and one fsync per spot). The cost of `synchronous=NORMAL` is
  that a power cut can lose the last few seconds of spots; it cannot corrupt the database. For scale: in the
  first minutes of real data, POTA added around 10 spots a minute, which if it held all day would be
  roughly 15,000 spots a day. At that rate that is on the order of 40 MB of writes a day. The database grows
  by about 0.5 KB per spot while raw JSON is kept, so a few MB a day. All of these are estimates from short
  samples: check `ls -lh spots.db` and `npm run check` after a few days. Each spot also stores its original
  JSON for 30 days by default (`--keep-raw-days`, 0 keeps it forever), after which only the parsed columns
  remain. If the file ever gets large, move it to a USB drive and set `SPOTS_DB=/path/to/spots.db` for both
  services (for example with `sudo systemctl edit spotscrub-poller`, adding an `[Service]` section with
  `Environment=SPOTS_DB=...`).
- **Clock.** The Pi has no battery-backed clock, so it relies on network time after boot. Raspberry Pi OS
  does this by default.
- **The map needs internet on the viewing device.** Leaflet is served from the Pi, but map tiles come from
  OpenStreetMap's public servers, which expect light use.

## See it live

The viewer on the Pi reads the database the poller is writing, so it is never more than one poll
(about 2 minutes) behind. Open `http://<pi-hostname>.local:3000` from any device on your home network.

### From outside the house

The simplest private way is [Tailscale](https://tailscale.com/download), which puts your devices on a private
network without opening anything on your router. As far as I know the free personal plan is enough:

1. On the Pi: `curl -fsSL https://tailscale.com/install.sh | sh`, then `sudo tailscale up` and sign in.
2. Install Tailscale on your phone or laptop and sign in to the same account.
3. Open `http://<pi-name>:3000`, using the Pi's name or its `100.x.y.z` address from the Tailscale admin page.

Do not port-forward the viewer to the internet: it has no login. If you would rather have a public address,
put something with authentication in front of it (Cloudflare Tunnel with Cloudflare Access, for example).

## Publish the archive to GitHub

The live view stays on the Pi. Once an hour the Pi can also export the archive and push it to a `data`
branch of this repo, so the long-term copy lives on GitHub: a backup if the SD card dies, and an optional
source for a shareable snapshot on GitHub Pages.

- **What gets pushed:** one file per UTC day, `data/2026/12/2026-12-12.jsonl` (one spot per line, parsed
  fields only), plus `data/index.json`. The branch is an orphan with no shared history with `main`. Files
  only grow at the end while their day is current, and nothing is committed when nothing changed.
- **Size:** at the rate seen in the first few minutes (roughly 10 spots a minute), a day is a few megabytes
  of text before git compresses it. Real data compresses much less well than test data, so measure rather
  than trust this: after a few days, look at the size of the `data` branch. If it ever gets unwieldy, squash
  it or start a new repo per year, because git keeps history forever.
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

### Optional: a shareable snapshot on GitHub Pages

This is not the live view. It publishes the page plus the archive as it stood when you ran it, so you can
share the archive with someone who cannot reach your Pi. It runs only when you start it.

1. Merge this into `main`.
2. **Settings > Pages > Build and deployment > Source: GitHub Actions.** (Pages for a private repository
   needs a paid GitHub plan.)
3. **Actions > Publish viewer to GitHub Pages > Run workflow.** The address is shown on the run and under
   Settings > Pages. Run it again whenever you want the snapshot refreshed.

On Pages there is no server, so the page loads the day files directly and does the time window in your
browser. To look at the archive that way on your own computer, copy `data/` from a checkout of the `data`
branch into `public/data/` (that folder is git-ignored) and serve `public/` with any static file server.

## Configuration

| Setting | Poller | Server |
|---|---|---|
| Database path | `--db`, `SPOTS_DB` | `--db`, `SPOTS_DB` |
| Poll interval (seconds, minimum 60) | `--interval` (default 120) | |
| Raw JSON retention (days, 0 = forever) | `--keep-raw-days` (default 30) | |
| Space-weather interval (seconds, minimum 300) | `--wx-interval` (default 900) | |
| Turn space-weather collection off | `--no-wx` | |
| Listen address and port | | `--host` (default 127.0.0.1), `--port` (default 3000), or `HOST`, `PORT` |

Run `node poller.js --help` for the full list.

## Map layers and panels

- **Heat**: where activations happen. One activation is one activator at one reference on one UTC day, so
  ten spots for the same park and day count once. Choose this day, the last 7 or 30 days, or all time.
- **Bands** (bottom left): a horizontal bar for each band that has spots, POTA green and SOTA orange, all scaled to
  the busiest band, so the chart fits any number of spots. Click a band to filter the map and list to it; click again to clear.
- **Space weather** (bottom right): Kp (green below 4, amber at 4, red from 5), solar flux, A index, solar wind
  speed, Bz and X-ray class at the scrubbed time, with a 24-hour Kp sparkline. Readings are stored every 15 minutes.
- **Rovers**: activators who are moving between sites get a purple ROVER badge, a numbered trail of the sites they
  visited so far, and the sequence in the popup. Untick Rovers to hide this.

### How roving is decided

Only the spots themselves are used, and only spots up to the time you are viewing, so scrubbing back shows how a rove
looked at that moment. The thresholds are in `ROVE` in `public/roving.js`.

1. **Site.** Consecutive spots for the same reference are one site. A spot for a different reference less than
   10 minutes after the site's last spot joins the same site (a two-fer, a SOTA summit inside a park, or a corrected
   typo). Nobody changes parks that fast.
2. **New site.** A different reference 10 minutes or more after the last spot starts a new site. Going back to an
   earlier reference later is a new site too.
3. **Session.** Sites chain together while the gap between one site's last spot and the next site's first spot is at
   most 10 hours. A longer gap (overnight, say) starts a fresh session, and only the newest session counts.
4. **Possible trip.** The straight-line speed between two consecutive sites must be 150 km/h or less. If it is higher,
   the same callsign was spotted in two far-apart places too quickly (a club callsign, or a wrong reference).
   That is not a rove: the session restarts at the later site and the pair is kept as a conflict. A site with no
   coordinates skips this check.
5. **Roving** means the current session has 2 or more sites.

Known limits: it relies on spotters, so a rover who is not spotted at a site is missed there; and straight-line
distance is a lower bound on the real trip, so a fast but real drive across a state can occasionally be flagged
as a conflict.

## Space-weather sources

Tried in this order, per value: a later source is asked only for values the earlier ones could not supply
(or supplied too old to trust: Kp 6 h, A index 36 h, flux 72 h, wind, Bz and X-ray 3 h).

1. **NOAA SWPC** (main): `https://services.swpc.noaa.gov`. Official, no key, has every value.
2. **HamQSL / N0NBH**: `https://www.hamqsl.com/solarxml.php`. One XML file with every value. It republishes NOAA
   data, so it protects against a SWPC endpoint or format problem rather than a NOAA outage. It states no usage terms,
   so it is only a fallback.
3. **GFZ Potsdam**: `https://kp.gfz.de/app/json/`. An independent geomagnetic service, but only Kp, A index and
   solar flux. Data is CC BY 4.0: GFZ Helmholtz Centre for Geosciences.

The `source` column of each stored reading says which were used. Note that "A index" is the running value in NOAA's feed
but the daily Ap from GFZ, and HamQSL's `magneticfield` is treated as Bz.

## Data sources

- POTA: `https://api.pota.app/spot/activator`
- SOTA spots: `https://api-db2.sota.org.uk/api` (the older `api2` host is deprecated). Read the terms at
  https://api-db2.sota.org.uk/docs.
- SOTA summit coordinates: SOTA's daily summit list, `https://storage.sota.org.uk/summitslist.csv`,
  loaded into the `summits` table and refreshed weekly.
- Space weather: see above. Heat layer: [Leaflet.heat](https://github.com/Leaflet/Leaflet.heat) (BSD-2-Clause),
  vendored in `public/vendor/leaflet-heat`.
