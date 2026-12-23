# Deployment: main is what runs

This is how the author runs Inkwell on a home server; the same setup as their other apps. What runs is always
the newest commit on `main`: push to `main` and the server deploys it within a minute or two.

A deploy script shared by all the apps (it lives on the server, not here) checks GitHub every minute. When `origin/main`
moved, it:

1. builds the commit into a new image while the old container keeps serving. The build type-checks and runs the tests, so
   a commit that fails either never goes live;
2. copies the databases, installs `deploy/docker-compose.yml` and switches containers;
3. checks that the new version is healthy and that no mail or settings went missing. If not, the old version comes back by
   itself.

The folder on the server:

| Path | What it is |
| --- | --- |
| `.env` | What's deployed: commit, subject, time, `ui` hash. |
| `data/` | `mail.db` (the mailbox copy, not backed up), `state.db` (backed up), `sync-status.json`. |
| `secrets/account.env` | Address and app password (mode 600), from `inkwell-mail-login`. |

To run it on your own: `docker build -f deploy/Dockerfile -t inkwell:local .`, then `deploy/docker-compose.yml`, then
`deploy/inkwell-mail-login` for the account. `docker exec -it inkwell inkwell pairing-code` pairs a device.

`GET /api/version` (no sign-in) says what's deployed.

## Address

`tailscale serve --bg --https=6443 http://127.0.0.1:8785`. The container's port is published on localhost only, so
Tailscale is the only way in.

## Monitoring

The server writes `data/sync-status.json` (`state`, `error`, `errorSince`, `lastRound`) after every sync round and every
error. The host's monitoring alerts when sync has been failing for a while (a revoked app password, say) or when a deploy
failed (`state/failed`).

## Backups

Back up `state.db` with `inkwell backup PATH` (a consistent copy while it runs), plus `secrets/` and the compose file.
`mail.db` can be left out: it downloads again.
