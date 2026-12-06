# Deployment: main is what runs

This is how the author runs Inkwell on a home server; the same setup as their other apps. What runs is always
the newest commit on `main`: push to `main` and the server deploys it within a minute.

## On the server

`/srv/services/inkwell`:

| Path | What it is |
| --- | --- |
| `repo/` | Fetch-only clone the deploys build from. |
| `src/` | The deployed commit's files. Replaced on every deploy; never edit it. |
| `.env` | What's deployed: commit, subject, time, `ui` hash. |
| `state/` | `deployed`, `failed`, `hold`, `build.log`, and the lock. |
| `data/` | `mail.db` (the mailbox copy, not backed up), `state.db` (backed up), `sync-status.json`. |
| `secrets/account.env` | Address and app password (mode 600), from `inkwell-mail-login`. |

`inkwell-deploy.timer` runs `inkwell-deploy auto` every minute (`deploy/auto-deploy.sh` and `deploy/systemd/`; a deploy
installs newer copies of both, plus the `inkwell` and `inkwell-mail-login` commands). When `origin/main` moved, it
builds the commit into a new image while the old container keeps serving (the build type-checks and runs the tests),
swaps containers, and waits for the health check. If the new one isn't healthy, the previous image comes back. A failure
is kept in `state/failed`.

- `inkwell-deploy now`: deploy `main` right away.
- `inkwell-deploy status`: what's deployed, what's on `main`, failures and holds.
- `inkwell-deploy rollback`: back to the image before the last deploy, until the next commit.
- `inkwell-deploy hold [why]` / `release`: pause or resume automatic deploys.

`GET /api/version` (no sign-in) says what's deployed.

## Address

`tailscale serve --bg --https=6443 http://127.0.0.1:8785`. The container's port is published on localhost only, so
Tailscale is the only way in.

## Monitoring

The server writes `data/sync-status.json` (`state`, `error`, `errorSince`, `lastRound`) after every sync round and every
error. The host's monitoring alerts when sync has been failing for a while (a revoked app password, say) or when a deploy
failed (`state/failed`).

## Backups

The host's daily snapshot runs `deploy/snapshot.conf`: `inkwell backup` writes a consistent copy of `state.db`, plus
`secrets/account.env` and the compose file. `mail.db` is left out: it downloads again.
