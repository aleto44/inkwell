<p align="center">
  <img src="public/icon-192.png" width="96" height="96" alt="">
</p>

<h1 align="center">Inkwell</h1>

<p align="center"><b>Your email, on your own server. Searched in milliseconds.</b><br>
A self-hosted copy of your IMAP mailbox (Yahoo, Gmail, iCloud, Outlook, anything with IMAP),<br>
with a fast installable web app in front and a spam filter you control.</p>

<p align="center">
  <img src="docs/screenshots/phone-inbox.png" width="30%" alt="Inbox on a phone">
  &nbsp;
  <img src="docs/screenshots/phone-search.png" width="30%" alt="Searching on a phone">
  &nbsp;
  <img src="docs/screenshots/phone-reader.png" width="30%" alt="A conversation on a phone">
</p>

<p align="center">
  <img src="docs/screenshots/desktop.png" width="92%" alt="Inkwell on a desktop">
</p>

## Why

Mail apps on a phone search your provider's server one slow request at a time, and searching mail from a few years ago
can take a long time, if it finds it at all. Inkwell keeps the whole mailbox in a SQLite database with a full-text
index on a server you own, so every search covers everything, instantly.

Your provider stays the real mailbox: Inkwell downloads everything, keeps up with new mail (IMAP IDLE, or pull down to check now),
and sends through the provider's SMTP. The provider never loses anything because of Inkwell. What *you* decide (what you
delete, archive, label or call spam, your rules) lives in Inkwell's own small database, which is the only thing that needs
backing up.

## Features

- **Instant search over everything.** SQLite FTS5 with stemming: words, `"exact phrases"`, `from:`, `to:`, `subject:`,
  `filename:`, `is:unread`, `is:starred`, `has:attachment`, `year:2019`, `after:2020-06`, `before:2021-01-15`,
  `newer:30d`, `older:1y`, `label:receipts`, `in:spam`, `in:anywhere`, and `-word` to leave things out. Results
  highlight the matching words and show how long the search took (single-digit milliseconds on a laptop).
- **Your spam filter.** Rules first (always or never spam, by address, domain, subject, text or recipient), then the
  provider's spam folder, then red flags, then a Bayesian filter that learns from the provider's spam folder, your inbox
  and, most of all, what you mark. "Never spam from this sender" overrides everything.
- **Red flags.** Scammers send from domains they own, so the usual checks pass, but they randomise names and subjects so
  no two copies match, and that has a shape: look-alike letters from other alphabets (`Pαypal`), digits for letters
  (`CL0UD5torage`), random capitals glued on (`your accountQCQYKCV2VI40QRQ`), one word repeated to drown the filter,
  throwaway domains (`.bond`, `.my.id`), and a whole hidden copy of some other company's newsletter under a picture, there
  for the filter to read while you see only the picture. Each sign has a weight; enough of them is spam, before the filter
  has learned a thing. On the author's 11,000-message mailbox they catch 134 scams the provider let through, and nothing
  else.
- **Who really sent this?** Tap the sender in a message: the provider's SPF, DKIM and DMARC results in plain words, the
  exact name (look-alike letters highlighted), the address replies and bounces go to, the server that sent it, how much
  mail you've had from that address and whether you've ever written to it, and any red flags.
- **See what's hidden, and why.** The Spam filters page counts what each reason is hiding (your rules, one by one; the
  provider's spam folder; the learning filter; what you marked) and what was rescued from the provider's spam folder.
  Every number opens the messages behind it, and swiping right on one says "Not spam".
- **Several accounts.** Switch between them in the menu, or see every inbox together. Each can keep everything or
  only the last N days (handy for an address that only gets deals and newsletters), sync every folder or just the
  standard ones, and notify or not. Replies go out from the account the message came to.
- **Delete without fear.** Deleting, archiving, labels and spam marks only change Inkwell; the provider keeps every
  message. Read and star marks sync both ways, so other apps stay in step.
- **Private by default.** Remote images are blocked until you ask (they tell senders when and where you opened a message),
  per message or always for a sender. HTML mail renders in a sandboxed frame with a strict Content Security Policy: no
  scripts, no forms, nothing loaded from outside.
- **A good app.** Installable PWA, dark and light themes, swipe right to archive and left to delete, long-press to
  select, conversations, undo, drafts saved as you type and shared between devices, contact suggestions, attachments,
  new-mail notifications (Web Push, end-to-end encrypted to the device), and keyboard shortcuts on a computer
  (`/` search, `j`/`k`, `e` archive, `#` delete, `s` star, `c` compose, `l` labels).
- **Small.** One Node process (TypeScript run directly by Node 24, no build step on the server) using built-in
  `node:sqlite`. Two dependencies do the mail work: [imapflow](https://github.com/postalsys/imapflow) and
  [postal-mime](https://github.com/postalsys/postal-mime).

<p align="center">
  <img src="docs/screenshots/phone-swipe.png" width="23%" alt="Swipe to archive">
  &nbsp;
  <img src="docs/screenshots/phone-html.png" width="23%" alt="HTML mail with images blocked">
  &nbsp;
  <img src="docs/screenshots/phone-compose.png" width="23%" alt="Compose with contact suggestions">
  &nbsp;
  <img src="docs/screenshots/phone-light.png" width="23%" alt="Light theme">
</p>

<p align="center">
  <img src="docs/screenshots/desktop-accounts.png" width="92%" alt="Several accounts, every inbox together">
</p>

<p align="center">
  <img src="docs/screenshots/desktop-filters.png" width="92%" alt="The Spam filters page">
</p>

<p align="center">
  <img src="docs/screenshots/desktop-thread.png" width="49%" alt="A conversation on a desktop">
  <img src="docs/screenshots/desktop-light.png" width="49%" alt="Light theme on a desktop">
</p>

## How it works

```
 provider (IMAP)  ──sync + IDLE──►  Inkwell server  ──►  the app (phone, desktop)
        ▲                           mail.db   copy of the mailbox + search index (re-downloadable)
        └── read/star marks ◄──     state.db  your deletions, archive, labels, rules, spam training,
 provider (SMTP)  ◄── sending                 drafts, devices (back this one up)
```

- **Sync** (`src/server/sync.ts`): one IMAP connection. Each round sends queued read/star marks, downloads messages it
  doesn't have (newest first, in batches, so new mail never waits behind the first big download), drops what the provider
  no longer has, and refreshes read/star marks. Between rounds it waits on the inbox with IDLE. Some
  providers (Yahoo) announce new mail late: pull the list down to check right away.
- **Identity**: a message's state is keyed by its `Message-ID`, so it survives downloading everything again, even from
  another provider. Restore `state.db`, let it sync, and every deletion, label and spam mark is back.
- **Deleting** only hides a message in Inkwell. If a message disappears *at the provider* (deleted in another app, or the
  provider emptied its spam folder), Inkwell's copy goes too: the provider is the record.

## Run it

Needs Docker (or Node 24). Inkwell has no login screen: it's meant to sit on a private network (it was built for
[Tailscale](https://tailscale.com)); devices pair once with a one-time code.

```bash
git clone https://github.com/aleto44/inkwell && cd inkwell
docker build -f deploy/Dockerfile -t inkwell .
mkdir -p data secrets && chmod 700 secrets
docker run -d --name inkwell -p 127.0.0.1:8785:8785 -v "$PWD/data:/data" -v "$PWD/secrets:/secrets:ro" inkwell
INKWELL_HOME=$PWD deploy/inkwell-mail-login       # your address and an app password (asked for, hidden)
docker exec inkwell inkwell pairing-code           # enter it in the app
```

Then put HTTPS in front of port 8785 (`tailscale serve --bg --https=6443 http://127.0.0.1:8785` with Tailscale;
service workers and notifications need HTTPS) and open it on your phone. "Add to home screen" installs it.

**Older mail (Yahoo):** Yahoo's IMAP shows only the newest 10,000 messages of each folder. Inkwell keeps everything
it has seen (mail that slides out of that window isn't treated as deleted), and older mail comes in once from Yahoo's
data download (Yahoo Privacy Dashboard > Download and view your data > Mail): unzip it where the container can see it
and run `inkwell import /data/import/<folder>` (mbox files or `.eml` files; `--dry-run` first counts). Messages already
here are skipped, so importing twice is safe.

**More accounts:** `inkwell-mail-login --account gmail` (any short name) adds another. It starts with the last 30
days, the standard folders and no notifications; change that in Settings. `inkwell remove-account gmail` clears its
copy (delete `secrets/accounts/gmail.env` too).

**App passwords:** Yahoo: Account info > Account security > Generate app password. Gmail: turn on 2-step verification,
then myaccount.google.com/apppasswords. iCloud: appleid.apple.com > App-Specific Passwords.

### Commands

```
inkwell pairing-code          # pair a device (one use, 15 minutes)
inkwell clients               # paired devices; remove-client ID|NAME to unpair one
inkwell stats                 # what's stored, per folder, and the last error
inkwell search "from:amazon year:2019"
inkwell import PATH           # mbox / .eml files (a provider's data download); --dry-run to count first
inkwell backup PATH           # consistent copy of state.db while it runs (what to back up)
inkwell demo                  # fill an empty data folder with made-up mail (the screenshots)
```

Outside Docker: `npm install`, `npm run build`, `npm run cli -- <command> --data data`, and
`npm run server -- --account secrets/account.env`. `npm run dev` serves the app with live reload on :5173.

## Backups

Back up `state.db` with `inkwell backup` (never copy the live file) and `secrets/account.env`. That's everything that
isn't at your provider. `mail.db` can be large and doesn't need backing up: a fresh Inkwell downloads it again and
your choices come back from `state.db`. [docs/deployment.md](docs/deployment.md) describes the author's setup
(continuous deployment from `main`, monitoring, snapshots).

## Development

```
npm run typecheck
npm test                       # unit tests (node:test)
node test/integration/imap.ts      # end to end against a throwaway Dovecot (instructions in the file)
node test/integration/accounts.ts  # two accounts, keep-the-last-N-days
```

- `src/server/`: `db.ts` (the two databases), `accounts.ts` (one sync per account), `ingest.ts` (parsing, search entries, contacts), `sync.ts` (IMAP),
  `mailbox.ts` (views, conversations, actions), `importer.ts` (mbox and .eml imports), `query.ts` (search syntax), `spam.ts` (rules and the filter), `redflags.ts` (scam shapes), `sender.ts` (who really sent a message),
  `render.ts` (safe HTML), `send.ts` (SMTP), `push.ts` (notifications), `app.ts` (HTTP API), `main.ts` (command line).
- `src/web/`: the app (React, no UI framework). `styles.css` is the whole design.
- TypeScript runs directly on Node 24 (type stripping): write only erasable TypeScript (no `enum`, no `namespace`).

## License

MIT
