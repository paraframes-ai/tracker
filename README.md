# ParaFrames Live

Real-time collaborative editing for the **ParaFrames** SwiftUI app — so you and
your coworker can see each other's edits live while **both keep using Xcode**.

It is **not** a replacement for git. It's a thin real-time layer that runs
*alongside* git:

| Concern | Tool |
| --- | --- |
| "Edit together right now, see each other's keystrokes merge" | **ParaFrames Live** (this) |
| Permanent history, branches, PRs, releases, code review | **git / GitHub** |

## Why not just git?

Git is snapshot-and-merge: it's built for *asynchronous* work with *manual*
conflict resolution. It will never feel real-time. Live collaboration needs a
different data model — a **CRDT** (Conflict-free Replicated Data Type), where
two people can edit the same line at the same time and the results converge
automatically, with no conflict prompt. That's what Google Docs and Figma use,
and it's what this uses ([Yjs](https://github.com/yjs/yjs)).

You keep committing and pushing to GitHub exactly as before. This just handles
the "we're both in the file at the same time" moment in between commits.

## How it works

```
  You (Xcode)                                          Coworker (Xcode)
      │ save .swift                                          │ save .swift
      ▼                                                      ▼
 ┌──────────┐   fs watch          relay (WebSocket)    ┌──────────┐
 │  daemon  │◀────────────▶ CRDT ◀────────────────────▶│  daemon  │
 │ (Yjs+fs) │  write-back    (encrypted updates)       │ (Yjs+fs) │
 └──────────┘                                           └──────────┘
```

Each side runs a **daemon** that watches the project folder, mirrors file
changes into a shared CRDT document, and writes merged changes from the other
side back to disk. A **relay** in the middle forwards CRDT updates between
peers and keeps them, so a session is still there after everyone has left. With
the default transport it cannot read what it forwards or keeps — updates are
encrypted end-to-end with a key that only the participants hold.

## What syncs (and what doesn't)

- ✅ Source text: `.swift`, `.h/.m/.mm/.c/.cpp`, `.json`, `.md`, `.strings`,
  `.metal`, `.entitlements`, … (configurable).
- 🚫 **`project.pbxproj`, build output, `DerivedData`, images, binaries** — left
  to git on purpose. Char-level merging would corrupt structured/binary files.
  When you add a file/target in Xcode, commit the `.pbxproj` through git as usual.

Line endings are normalized: the shared document holds LF, and each machine keeps
whatever convention its own files use. Mixed macOS/Windows sessions work without
either side configuring an editor.

## Setup

```bash
tracker login
tracker share ~/Projects/ParaFrames
```

`login` opens your browser to sign in with your account on the git server, a
[Forgejo](https://forgejo.org) instance (`git.paraframes.org` by default). A
GitHub account does not work here. On a machine with no browser, create an access
token in your Forgejo settings and pipe it in:

```bash
printf '%s' "$TOKEN" | tracker login --forgejo-token
```

`share` prints an invite:

```
✓ session: ashwin/paraframes

  invite:  tracker join ashwin/paraframes#kR7fJ2mQ8vN3xP1wL5tY9bC4dF6hJ0aS2eG7uI8oK3M
```

Your coworker runs that line with their own checkout:

```bash
tracker join ashwin/paraframes#kR7fJ2mQ... --root ~/dev/ParaFrames
```

Now edit in Xcode as normal. Saved changes appear in your coworker's checkout
within a moment, and vice-versa — including simultaneous edits to the same file.

**The part after `#` is the encryption key.** It never reaches the relay, and
anyone holding it can read and write the session — treat the whole invite as a
secret and send it over a channel you trust. `--allow=<user,...>` on `share`
additionally restricts joins to named accounts.

### Commands

```
tracker login                        sign in through your browser (Forgejo)
    --git-host=<url>                 Forgejo server to sign in against
    --forgejo-token[=<token>]        use an access token instead of a browser
                                     (omit the value to read it from stdin)
    --dev=<username>                 local testing only; relay needs
                                     TRACKER_DEV_AUTH=1
tracker logout                       forget the stored token
tracker whoami                       print the authenticated username
tracker status                       show auth and config state

tracker share [path]                 start a session, print an invite
    --session=<name>                 default: basename of path
    --allow=<user,...>               restrict joins by username
    --name=<label>                   display name for presence

tracker join <owner/session#key>     attach to an existing session
    --root=<path>                    local directory to sync

tracker checkpoint "<name>"          save every shared file under a name
tracker history [path]               list checkpoints
tracker history delete <id>          remove one, for everyone
tracker compare <id> [<id>] [path]   what changed since it, or between two
tracker restore <id> <path>...       put back files, for everyone
    --root=<path>                    for these, if not run inside the folder
    --yes                            restore and delete: do not ask first

tracker sync -- [legacy flags]       self-hosted shared-secret relay
```

### Version history

Anyone in a session can save a named checkpoint and go back to it, file by file.
The commands talk to the `tracker` already running for the folder, so run them
inside it while the session is up:

```bash
tracker checkpoint "before the refactor"
tracker history
tracker compare 3f9a1c07 src/App.swift
tracker restore 3f9a1c07 src/App.swift
```

`restore` shows the difference and asks first. It arrives for everyone as an
ordinary edit, so anything a collaborator is typing at that moment is merged in,
and it saves an automatic checkpoint so it can be undone.

- Checkpoints are encrypted like the files, and last as long as the session does:
  30 days after it was last used. **Git is still your permanent history.**
- Everyone who joins, now or later, can read them, including text since deleted.
- They cover only files that sync, so not images or `project.pbxproj`.
- A session holds 8 MB of compressed history and the last 10 automatic
  checkpoints.
- The author is the name that person's client recorded. Someone holding the invite
  could fake it.
- Not available on the legacy shared-secret relay.

## From source

Requires Node.js ≥ 20 (WebCrypto is used for encryption).

```bash
npm install
node src/cli.js login
```

Run the tests with `npm test`. They start a relay and two sync daemons on
localhost, so no account or network access is needed.

## Configuration

`include` / `exclude` globs can be overridden in `pf-sync.config.json` — copy
`pf-sync.config.example.json` to start. `--root` and `--name` are per-machine.

For the legacy self-hosted transport, `relay`, `room`, and `token` **must match**
between participants. Precedence: CLI flags → env (`PF_RELAY`, `PF_ROOM`,
`PF_ROOT`, `PF_NAME`, `PF_TOKEN`) → `pf-sync.config.json` → defaults.

## Self-hosting

You don't need to run a server to use this. If you'd rather not route even
ciphertext through someone else's machine, see
**[docs/self-hosting.md](docs/self-hosting.md)** — it covers both the
authenticated end-to-end relay and the original shared-secret relay (including
the Tailscale + MagicDNS recipe for a GCE e2-small).

The design is written up in
**[RFC 001](docs/rfc-001-hosted-relay.md)** — protocol, auth flow, invite
format, threat model, and quotas.

## Safety notes / current limitations

- **Baseline rule:** join a session for the first time from the same clean git
  commit. If your local copy of a file differs from the shared copy then, the
  shared copy wins and your local version is saved to `.pf-sync-trash/` (nothing
  is silently lost).
- **Coming back** to a session merges what you changed while away with what others
  changed. That includes anything git did to your files, such as switching
  branches, so return on the branch the session is about. To make this possible,
  each machine keeps a copy of the session's text in `~/.local/state/tracker/`,
  readable only by you.
- **Deletes** from your coworker move your local file to `.pf-sync-trash/` rather
  than hard-deleting.
- The relay keeps a session, encrypted, for 30 days after it was last used. A
  self-hosted relay does so only if it is given somewhere to keep it (see
  [docs/self-hosting.md](docs/self-hosting.md)). Git remains your durable source
  of truth.
- **Metadata is not encrypted.** The relay operator can see usernames, session
  names, peer counts, message sizes, and timing — just not file contents or
  names.
- **No forward secrecy** yet: whoever holds a room key can read that session's
  traffic, including what the relay has kept. Rotating means issuing a new invite.

## Roadmap

- Presence in Xcode (collaborator cursors) via a Source Editor extension.
- Forward secrecy via per-session key agreement between peers.
- A menu-bar app wrapper so non-terminal users can start/stop a session.
