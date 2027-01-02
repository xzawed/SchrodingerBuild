<p align="center"><b>English</b> · <a href="README.ko.md">한국어</a></p>

<p align="center">
  <img src="docs/assets/readme/hero-en.svg" width="100%" alt="SchrodingerBuild: source code stays encrypted in Git, in backups and in every clone, and you edit and build it decrypted inside disposable containers.">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="#roadmap"><img src="https://img.shields.io/badge/status-pre--release-orange" alt="Status: pre-release"></a>
  <a href="#file-format"><img src="https://img.shields.io/badge/encryption-AES--256--GCM-6f42c1" alt="Encryption: AES-256-GCM"></a>
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs welcome"></a>
  <br>
  <a href="docs/extension.md"><img src="https://img.shields.io/badge/editor-Cursor_%7C_VS_Code-007ACC" alt="Editor: Cursor | VS Code"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.12 or later"></a>
  <a href="https://pnpm.io/"><img src="https://img.shields.io/badge/pnpm-10.32.1-F69220?logo=pnpm&logoColor=white" alt="pnpm 10.32.1"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript: strict"></a>
  <a href="https://www.postgresql.org/"><img src="https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white" alt="PostgreSQL 17"></a>
  <a href="docker-compose.yml"><img src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white" alt="Docker Compose"></a>
</p>

<p align="center">
  <a href="#why">Why</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#threat-model">Threat model</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#documentation">Documentation</a>
</p>

SchrodingerBuild encrypts every file in a repository, whatever the language, and encrypts the file and folder names too. In the repository, its history and every clone, file contents and names are ciphertext; Git's own metadata, such as commit messages, stays readable. Developers edit the code decrypted inside a disposable dev container, and builds decrypt it inside short-lived containers. Without a key from your own key server, the files in a copy of the repository are unreadable.

> [!NOTE]
> **Pre-release.** Working today: the cryptography library, the self-hosted key server, the editor extension for Cursor and VS Code (edit, run, test and debug inside a container; readable Git diff, merge, history, blame and branch comparison in the container window), and the `sbuild` command (sealed builds and protected runs). You build the extension and the command from this repository; publishing a GitHub release uploads the VSIX and the packed CLI. GitHub releases are marked as pre-releases until the server is verified on a hosted deployment (Railway + Supabase); so far it has been measured only with `docker compose` ([phase-1 verdict](docs/superpowers/reports/2026-12-13-phase1-verdict.md)). See the [roadmap](#roadmap).

## Why

Source code leaks in ordinary ways. SchrodingerBuild makes the leaked copy useless without a key, and keeps everyday development close to normal.

| How code leaks | What the copy contains without SchrodingerBuild | With SchrodingerBuild |
|---|---|---|
| A repository is copied or pushed to the wrong remote | The full source | Ciphertext with encrypted file names |
| A backup or a file share is exposed | The full source | Ciphertext |
| A laptop is lost or stolen | A working clone | Ciphertext. Decrypting needs your key server and an edit session that has not expired (24 hours by default) or been revoked by an admin; a new session needs the password and a one-time code |
| A member leaves the team | A working clone, kept forever | Access is revoked; new saves use a new data-key version the former member never received |

## Same repository, two views

<p align="center">
  <img src="docs/assets/readme/two-views-en.svg" width="100%" alt="Left: the host clone shows base32-encrypted names and binary content that starts with the SCHR magic; git diff --stat reports binary changes. Right: the container window shows the same files with readable names and Go source.">
</p>

Git, remotes and backups only ever see the left side. The right side exists while an edit session is open, inside the container's memory file system (tmpfs). The names and the hex bytes in the picture are real output of `@sbuild/crypto`.

## How it works

### Architecture

<p align="center">
  <img src="docs/assets/readme/architecture-en.svg" width="100%" alt="Architecture. Top: the self-hosted key server with PostgreSQL holding wrapped keys, and the Git remote holding encrypted files. Developer PC: sbuild-ui and the sbuild CLI get keys from the key server; the host clone holds encrypted files and plain Git metadata and syncs with the Git remote. Docker: the dev container runs sbuild-workspace with keys in memory and plaintext in tmpfs, connected to the clone by a ciphertext /repo bind mount; the build and run containers use a no-network helper and a tmpfs volume, reading the clone read-only.">
</p>

- **Only ciphertext reaches the host clone.** The clone reaches the container as a read-only bind mount. The sync engine encrypts each edit and hands it to sbuild-ui on the host, which checks the file format and the encrypted name and writes it atomically. Code in the container cannot write into the clone. As a backstop, the end-of-session check looks for anything else that appeared in the clone, and such a clone is not reopened.
- **Keys travel in memory.** The host extension hands keys to the container as VS Code command arguments, never as Docker run arguments, environment variables, labels or files, and the container zeroes them when the session ends.
- **The server holds keys, not code.** It hands keys only to authenticated members, records security-relevant actions in an audit log, and never returns the master key.

| Component | Runs on | Holds |
|---|---|---|
| `sbuild-ui` | Host, inside the editor | The edit-session token in the OS secret store. Keys in memory while it decrypts `schrodinger.yml` (to pick the dev image, and with `dev.target` that target's build Dockerfile, which goes only to `docker build`'s standard input) and passes them to the container. Its logs, notifications and saved state carry counts, never plaintext names or contents |
| `sbuild-workspace` | Dev container | The data key and name key in memory; plaintext only in tmpfs |
| Key server | Your server | Keys wrapped in PostgreSQL. The root key comes from an environment variable or a Docker secret |
| `sbuild` CLI | Host | Keys until it hands them to the helper. Decrypts only `schrodinger.yml` and the target's Dockerfiles, in memory. Writes the sealed `.sbx`; Docker keeps the environment images (with the Dockerfile text) and any cache volumes of downloaded dependencies |
| Helper and guard | Build and run containers | The helper unpacks and seals with no network. The guard stops the job when the CLI goes away |

### Editing a protected repository

```mermaid
sequenceDiagram
  autonumber
  actor Dev as Developer
  participant UI as sbuild-ui (host)
  participant Srv as Key server
  participant WS as sbuild-workspace (container)
  participant Clone as Host clone

  Dev->>UI: Start editing in the local window
  UI->>Srv: Log in with password and OTP, unless a session token is still valid
  Srv-->>UI: Edit-session token (24 h by default), data key, name key
  UI->>UI: Decrypt schrodinger.yml in memory to pick the dev image
  UI->>WS: Start the dev container and switch the window
  UI->>Srv: The container window fetches the keys again
  Srv-->>UI: Active data key and name key
  UI->>WS: WS.start with the keys
  WS->>Clone: Read ciphertext from /repo
  WS->>WS: Decrypt into /workspace (tmpfs)
  par While you edit
    Dev->>WS: Edit and save
    WS->>UI: Encrypt and ask the host to apply
    UI->>Clone: Check and write atomically
  and Every 30 seconds
    UI->>Srv: Heartbeat
    UI->>WS: Ping
  end
  Dev->>UI: End editing
  UI->>WS: Write what is left (the session stays open)
  UI->>WS: Save, WS.stop (last sync, drafts, keys zeroed)
  UI->>UI: Remove the container and check the clone
  UI->>UI: Reopen the clone only if the check is clean
```

The login token is used only to issue the edit session and is then discarded. A session also ends on expiry, revocation, a lost connection to the server, or a vanished container. Unsaved editors, and saved files that did not reach the clone in time, are kept as encrypted drafts and come back at the next start, except when the container vanished or the workspace extension no longer answers. Do not count on a draft after a forced quit, and a power loss leaves none; the 1-second autosave is what remains. If the editor crashes, the watchdog inside the container ends the container about 290 seconds later. The exact rules and timings are in [docs/extension.md](docs/extension.md#세션이-끝나는-경우와-안내-문구).

Commit from the container window's Source Control view, or from the local window or a host terminal. Push from the local window or a host terminal. A commit made in the container window is carried out by the host's Git. It runs no repository hooks, and it is refused while commit signing is on, so make commits that need hooks or a signature on the host. Git stores file contents and names as ciphertext; commit messages stay as you write them.

### Sealed build and run

```mermaid
sequenceDiagram
  autonumber
  participant CLI as sbuild CLI
  participant Srv as Key server
  participant H as Helper (no network)
  participant B as Build container
  participant A as App container

  Note over CLI,B: sbuild build
  CLI->>Srv: Log in, one-time build token
  Srv-->>CLI: Data keys and name key
  CLI->>H: Keys on stdin
  H->>H: Decrypt the clone into a tmpfs volume
  CLI->>B: Run the build command, no keys inside
  H-->>CLI: Seal the artifacts into a .sbx file
  CLI->>CLI: Delete the volume and log out

  Note over CLI,B: sbuild test
  CLI->>Srv: Log in, one-time build token
  CLI->>H: Keys on stdin; the helper drops them once the source is decrypted
  CLI->>B: Run the test command, no keys inside
  H-->>CLI: Write only the chosen reports, then the CLI renames the folder

  Note over CLI,A: sbuild run app.sbx
  CLI->>Srv: Log in, one-time run token
  Srv-->>CLI: Artifact keys only
  CLI->>H: Artifact keys on stdin
  H->>H: Unseal into a tmpfs volume
  CLI->>A: Start the app, ports on 127.0.0.1 unless -p says otherwise
  CLI->>CLI: When the app stops, delete the volume and log out
```

A run token returns **artifact keys only**. An artifact key opens and seals `.sbx` files and nothing else, so permission to run software is not permission to read its source. Because it can also seal, let only the people who build write to the place `.sbx` files are kept ([deploy-run.md](docs/operations/deploy-run.md), in Korean). Targets live in `schrodinger.yml`; [examples/](examples/README.md) has one project with Rust, Go, Python, Node.js, C/C++, Java and C# targets.

### Keys

```mermaid
flowchart TD
  RK["Root key<br/>env var or Docker secret, outside the database"]
  MK["Master key<br/>wrapped in the database, never leaves the server"]
  DEK["Project data keys (DEK)<br/>versions: active, readonly, destroyed"]
  NK["Project name key<br/>one per project"]
  AK["Artifact key<br/>derived from a DEK by HKDF, never stored"]
  OTP["OTP secrets"]
  F["File contents"]
  N["File and folder names"]
  S["Sealed build output (.sbx)"]

  RK -->|wraps| MK
  RK -->|seals| OTP
  MK -->|wraps| DEK
  MK -->|wraps| NK
  DEK -.->|derives| AK
  DEK -->|encrypts| F
  NK -->|encrypts| N
  AK -->|"derives a seal key per file"| S
```

| Event | What happens | Files rewritten? |
|---|---|---|
| Master key rotation (default every 7 days) | The server re-wraps every data key and name key | No |
| Member removed or account deactivated | A new data-key version becomes active; the project is marked "re-encryption needed" | New saves use the new version at once. `SchrodingerBuild: 저장소 재암호화` (re-encrypt repository) rewrites the checkout |
| Admin destroys an old data-key version | Every file encrypted with that version becomes permanently unreadable: in history, on other branches, and in any checkout not yet re-encrypted | No |
| Root key replaced | The admin re-wraps master keys and reseals OTP secrets with the new root key | No |

| Who asks | What the server returns |
|---|---|
| Editor (edit session) | Active data key, name key, and older versions that are not destroyed, on request |
| `sbuild build`, `sbuild test` (build token) | Data-key versions and the name key |
| `sbuild run` (run token) | Artifact keys only |
| `sbuild run` on a server (deploy credential) | Artifact keys only |

### File format

<p align="center">
  <img src="docs/assets/readme/file-format-en.svg" width="100%" alt="Encrypted file layout: a 37-byte header (SCHR magic 4 bytes, format version 1 byte, project ID 16 bytes, DEK version 4 bytes, nonce 12 bytes), the ciphertext, and a 16-byte GCM tag. The header and the normalized relative path form the additional authenticated data.">
</p>

Each file name is encrypted segment by segment with the project name key (AES-256-CTR with an HMAC-derived IV, written as lowercase base32). The same name under the same parent always encrypts to the same string, so Git can still track files. Details: [docs/crypto.md](docs/crypto.md).

**What a copy of the repository reveals without a key:**

| Visible | Hidden |
|---|---|
| How deep folders go and which names share a folder (`/` is not encrypted) | File and folder names |
| The length of each name, in UTF-8 bytes | File contents |
| Each file's size (plaintext + 53 bytes) | What is inside a sealed `.sbx` (file names, count, language) |
| The clear header: format, project ID, data-key version, nonce | |
| Git metadata: commit messages, authors, branch names | |
| In a clone's `.git/config`: the server URL, project ID, clone ID and dev image name | |

## Threat model

| 🛡️ Protects against | ⚠️ Does not protect against |
|---|---|
| A leaked repository, backup or clone in the hands of someone without a key | Anyone who can run programs as the developer, use Docker, or act as administrator on the developer PC while code is decrypted there. The Docker VM's swap |
| Modified, swapped or moved encrypted files (authenticated encryption bound to the path) | An authorized developer copying plaintext off the screen |
| A former member's old keys against code saved after they lost access | Keys a member took while they had access: they still open the history they cover, even after an admin destroys those key versions on the server. Names are the exception: the name key does not rotate, so a former member who still gets new commits can read the names of new or renamed files and folders, not their contents ([offboarding.md](docs/operations/offboarding.md)) |
| A leaked run credential opening source code (run tokens get artifact keys only) | Reverse engineering of build output. For interpreted languages such as Python, the sealed artifact contains the source it ships |
| A lost laptop: decrypting needs the key server and a valid edit session, which an admin can revoke | Build commands, dependencies and dev-container code: they see plaintext, and dev-container code can change the editor server and extensions that later sessions on that PC load ([SECURITY.md](SECURITY.md#known-limitations)). Use trusted images and dependencies |
| | A return to an older version of a file, a deleted file, or a file sealed with an old key that someone kept: none of these is detected. Control who can write to the repository ([SECURITY.md](SECURITY.md#known-limitations)) |
| | Cursor AI chat and indexing, and the editor's own records such as file names and search history (accepted, listed in [plaintext-locations.md](docs/operations/plaintext-locations.md)) |
| | Plaintext committed before adoption. Start protected projects in a fresh repository |
| | The metadata in the table above: name lengths, folder shape, sizes, the clear header, Git metadata |
| | Code that runs in a browser or ships to customer machines |

> [!IMPORTANT]
> SchrodingerBuild is **not zero-knowledge** toward its operator. Whoever holds both the root key and the database can unwrap every key. Run the key server on infrastructure you trust.

The full threat model is §1.1 of the [overall design](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md). Measured locations where an editor may still leave plaintext on the host are in [docs/operations/plaintext-locations.md](docs/operations/plaintext-locations.md).

## Roadmap

```mermaid
flowchart LR
  M1["✅ M1 · M1.1<br/>Crypto library<br/>key server"] --> M2["✅ M2<br/>Edit in a<br/>container"]
  M2 --> M3A["✅ M3-A<br/>Sealed build<br/>and run"]
  M3A --> M3B["✅ M3-B<br/>Run, test, debug<br/>in the editor"]
  M3B --> M4["✅ M4<br/>Git diff<br/>and merge"]
  M4 --> M5["✅ M5<br/>Node.js, C/C++,<br/>Java, C#"]
  M4 --> M9["✅ M9<br/>Git history<br/>and blame"]
  M9 --> M10["✅ M10<br/>Rename pairing<br/>by content"]
  M10 --> M11["✅ M11<br/>Stage and commit<br/>in the container window"]
  M3A --> M12["✅ M12<br/>sbuild test<br/>and test reports"]
  M12 --> M13["✅ M13<br/>Edit in a target's<br/>build environment"]
  M3A --> M14["✅ M14<br/>Deploy credentials,<br/>unattended runs"]
  M1 -.-> M6["🗓️ M6<br/>Cloud deployment<br/>check"]
```

| Area | Milestone | Status |
|---|---|---|
| Cryptography library: file format, key wrapping, path binding, name encryption | M1 | ✅ Done |
| Key server: TOTP login, projects and members, key rotation, account recovery, lockout, audit log | M1, M1.1 | ✅ Done |
| Self-hosted deployment with Docker Compose | M1 | ✅ Done |
| Editor integration, Cursor first and VS Code compatible: edit in a container, encrypt on save, encrypted names, drafts, re-encryption, import of existing code | M2 | ✅ Done |
| Sealed builds and protected runs (`sbuild build`, `sbuild run`) | M3-A | ✅ Done |
| Run, test and debug inside the editor's container: Go, Python and Rust; forwarded ports on localhost only | M3-B | ✅ Done |
| Readable Git diff and merge for encrypted files, shown only in the container window | M4 | ✅ Done |
| More languages: Node.js (TypeScript), C/C++, Java, C# | M5 | ✅ Done |
| Readable Git history (file and commit history, blame, branch comparison), shown only in the container window | M9 | ✅ Done |
| Rename pairing by content in the container window's change list and history | M10 | ✅ Done |
| Stage, unstage and commit files by plaintext path in the container window, including merge commits; Git writes stay on the host | M11 | ✅ Done |
| Tests without the editor (`sbuild test`), with only the chosen test reports written to the host | M12 | ✅ Done |
| Edit in a target's build environment (`dev.target`): the editor container is built from the target's build Dockerfile, the same image `sbuild build` uses | M13 | ✅ Done |
| Deploy credentials for unattended runs on a server; they can open build output but not source | M14 | ✅ Done |
| The same server image on Railway + Supabase, checked end to end | M6 | 🗓️ Not started |

## Getting started

| You want to… | Start here |
|---|---|
| Edit a protected repository in Cursor or VS Code | [Editor extension guide](docs/extension.md) |
| Build and run sealed artifacts | [CLI guide](docs/cli.md) and [examples/](examples/README.md) |
| Run the key server for your team | [Self-hosted deployment](#self-hosted-deployment), [server guide: deployment, backup, restore](docs/operations/deploy-server.md), [`.env.example`](.env.example), [operator guides](docs/operations/) |
| Work on SchrodingerBuild itself | [Build and test](#build-and-test), [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) |

### Requirements

| | Version | Needed for |
|---|---|---|
| Node.js | 22.12 or later | Everything |
| pnpm | 10.32.1 (`corepack enable` picks the pinned version) | Building from source |
| Docker | Windows: Docker Desktop with the WSL2 backend. Linux: Docker Engine (rootful), measured for the `sbuild` CLI but not for editing. arm64 Linux: the CLI and the container security checks are measured on a real arm64 machine, editing only under emulation. macOS: not measured | Dev containers, builds, server tests |
| Editor | Cursor (measured on 3.27–3.31) or VS Code 1.144 or later; the extensions install on VS Code 1.128 or later and refuse to start editing below 1.144 | Editing |
| Container extension | Cursor: `anysphere.remote-containers`; VS Code: `ms-vscode-remote.remote-containers` | Editing |
| Go | 1.27 or later | Only to build the CLI's guard binary |

### Install the editor extension and the CLI

```sh
corepack enable && pnpm install

# Editor extension: one VSIX; it carries the container-side extension inside
pnpm --filter sbuild-ui package
cursor --install-extension packages/ext-ui/dist/sbuild-ui.vsix    # VS Code: code --install-extension …

# sbuild CLI: bundle, guard binary (needs Go) and tarball
pnpm --filter @sbuild/cli run pack:cli
npm install -g packages/cli/dist/sbuild-cli-<version>.tgz
```

Publishing a GitHub release uploads the same two files, `sbuild-ui.vsix` and `sbuild-cli-<version>.tgz`, to it. You can download them from the [Releases page](https://github.com/xzawed/SchrodingerBuild/releases) (v0.2.14 and later) and run the two install commands on the downloaded files instead.

To check a download, use the [GitHub CLI](https://cli.github.com/) (2.68 or later, signed in). `<tag>` is the tag of the release:

```sh
gh attestation verify sbuild-ui.vsix --repo xzawed/SchrodingerBuild --signer-workflow xzawed/SchrodingerBuild/.github/workflows/release-vsix.yml --source-ref refs/tags/<tag>
gh attestation verify sbuild-cli-<version>.tgz --repo xzawed/SchrodingerBuild --signer-workflow xzawed/SchrodingerBuild/.github/workflows/release-cli.yml --source-ref refs/tags/<tag>
```

When it succeeds, this repository's release workflow built exactly this file from the commit of that tag. It does not show that the source or its dependencies are free of defects, or that nobody has put a harmful change into the repository itself. Releases up to v0.2.11 have no such attestation, so the command fails for them.

Then, in a clone of a protected repository:

1. Run **`SchrodingerBuild: 편집 시작`** (start editing) from the command palette. The first time, it asks for the server URL. For a new, empty repository, run **`SchrodingerBuild: 보호된 프로젝트에 연결`** (connect to a protected project) first to record the server URL and project ID. Cursor ships with workspace trust turned off, so tasks and settings stored in a folder can take effect when you open it, without a question. The extension offers to turn trust on; you do not need to trust a protected clone to edit it, but in an untrusted clone the local window's Source Control is off ([editor extension guide](docs/extension.md), in Korean).
2. Sign in with your password and one-time code. The window reopens inside the dev container.
3. Edit, run, test and debug as usual. Commit from the container window or on the host, and push from a host terminal; in a clone you trust, the local window's Source Control can push too.
4. Build with `sbuild build <target>` and run the result with `sbuild run <file>.sbx`. Run a target's tests with `sbuild test <target>`; the reports it picks land in `<UTC>-<8 hex>.reports` in the output folder ([docs/cli.md](docs/cli.md)).
5. To keep a sealed file running on a server without anyone signing in, an admin creates a deploy credential for the project and the server runs `sbuild run` under systemd ([docs/operations/deploy-run.md](docs/operations/deploy-run.md), in Korean). Unattended runs are supported on Linux only.

To bring existing plaintext code into a new protected repository, use **`SchrodingerBuild: 기존 코드 가져오기`** (import existing code). Command titles are in Korean for now.

### Build and test

```sh
corepack enable && pnpm install
pnpm dev:db       # PostgreSQL 17 for development and tests
pnpm typecheck
pnpm build
pnpm test
```

- Server tests run against a real PostgreSQL. Each test creates and drops its own database.
- To test one package, run `pnpm --filter <name> test`, where `<name>` is the `name` in that package's `package.json` (for example `@sbuild/sync` or `sbuild-ui`).
- `node scripts/test-linux.mjs` runs the `@sbuild/sync`, `sbuild-workspace` and `@sbuild/cli` tests in a Linux container, including the symbolic-link and file-mode tests that Windows skips.

### Run the server locally

The server does not read `.env` by itself; pass it with Node's `--env-file`.

1. Copy `.env.example` to `.env`. Never commit `.env`.
2. In `.env`, set a freshly generated `ROOT_KEY`, keep `ROOT_KEY_ID` (required), and set `MAIL_TRANSPORT=log` for development. `.env.example` explains every variable.
3. Build and start:

   ```sh
   pnpm dev:db
   pnpm build
   node --env-file=.env packages/server/dist/main.js
   ```

4. In another terminal, create the first administrator:

   ```sh
   node --env-file=.env packages/server/dist/bootstrap.js create-admin --email=admin@example.com
   ```

   It asks for the password (at least 12 characters) twice and does not show it. In a script, pipe the password in and add `--password-stdin`; it is never taken as an argument. It then prints an `otpauth://` address once: add it to an authenticator app.

5. Check the server: `curl http://localhost:8080/healthz` returns `{"ok":true}`.

`MAIL_TRANSPORT=log` writes account links and one-time codes to the server log. Use it only on your own machine.

### Self-hosted deployment

```mermaid
flowchart LR
  Clients["Editors and sbuild CLI"] -->|HTTPS| Proxy["TLS reverse proxy"]
  Proxy -->|"127.0.0.1:8080"| Srv["sbuild server container"]
  Secret[("Docker secret<br/>root_key")] -.-> Srv
  Srv --> PG[("PostgreSQL 17<br/>volume pgdata")]
```

`docker-compose.yml` runs PostgreSQL and the server, publishes the server on the loopback interface only, and supplies the root key as a Docker secret. Put a TLS reverse proxy in front and turn on the HTTPS-only settings in `.env.example`. The server has no restart policy at first, so that a wrong setting does not make it start over and over. Once it has started properly, turn on the `restart: unless-stopped` line in `docker-compose.yml` and run `docker compose up -d` again, because a running container keeps its old policy; otherwise it stays down after a crash or a reboot.

> [!WARNING]
> Back up the root key and the database, **separately** and securely. The database holds the keys only in wrapped form, and only the root key unwraps them: losing either one without a backup makes the encrypted code unrecoverable. Every key rotation makes a new key, so one backup at the start is not enough: back up daily, and right after you create a project or rotate its keys.

Keep two administrators. One can restore the other through the admin API; with only one, getting back in after a lost password or OTP device takes a command in the server's shell ([account-recovery.md](docs/operations/account-recovery.md)).

The steps from the first start to the reverse proxy, backup, restore, upgrades and going back a version are in [docs/operations/deploy-server.md](docs/operations/deploy-server.md) (in Korean). A restore also brings back access that was revoked after the backup; that guide says how to revoke it again.

The other operator procedures (account recovery, offboarding, running sealed files on a server, refreshing the server's images, offline mirror) are in [docs/operations/](docs/operations/).

## Repository layout

```mermaid
flowchart TB
  crypto["@sbuild/crypto"]
  ec["@sbuild/edit-client"]
  proto["@sbuild/ext-protocol"]
  crypto --> sync["@sbuild/sync"]
  crypto --> server["@sbuild/server<br/>key server"]
  sync --> ws["sbuild-workspace<br/>container extension"]
  proto --> ws
  proto --> ui["sbuild-ui<br/>host extension"]
  ec --> ui
  proto --> targets["@sbuild/targets"]
  targets --> ui
  tools["@sbuild/host-tools"] --> ui
  tools --> cli
  targets --> cli["@sbuild/cli<br/>with Go guard"]
  ec --> cli
  ws -. "packaged inside the VSIX" .-> ui
```

<sub>Arrows point from a package to the packages that use it. `sbuild-ui`, `sbuild-workspace`, `@sbuild/targets` and `@sbuild/cli` also use `@sbuild/crypto` directly; those four arrows are left out for readability.</sub>

```
packages/
  crypto/         @sbuild/crypto         file format, key wrapping, name encryption, sealing
  server/         @sbuild/server         authentication and key server (Fastify, PostgreSQL)
  sync/           @sbuild/sync           sync: ciphertext repository ↔ plaintext workspace
  edit-client/    @sbuild/edit-client    edit-session HTTP client and session monitor
  ext-protocol/   @sbuild/ext-protocol   commands shared by the two extensions
  ext-ui/         sbuild-ui              host extension: login, container, window
  ext-workspace/  sbuild-workspace       container extension: sync; packaged inside sbuild-ui
  targets/        @sbuild/targets        schrodinger.yml targets: parser, rules, globs, env image tags (CLI, sbuild-ui)
  host-tools/     @sbuild/host-tools     finds git and docker on the user's PC, turns git filters off, ends a docker client with what it started (CLI, sbuild-ui)
  cli/            @sbuild/cli            sbuild: sealed build and run; guard/ holds the Go guard
images/                                  dev images (Go, Python, Rust, Node.js, C/C++, Java, C#) and the watchdog
examples/                                one project with Rust, Go, Python, Node.js, C/C++, Java, C# build targets
docker/                                  server container image
docs/                                    guides, designs, plans, measurement reports
scripts/                                 CI checks, the Linux test runner and the e2e harness
docker-compose.yml                       self-hosted deployment (PostgreSQL + server)
docker-compose.dev.yml                   PostgreSQL for development and tests
.env.example                             every server setting, with defaults and notes
spikes/                                  discarded prototypes, not built or tested
```

## Documentation

| Question | Where |
|---|---|
| How do I install and use the editor extension? | [docs/extension.md](docs/extension.md) |
| How do I build and run with `sbuild`? | [docs/cli.md](docs/cli.md), [examples/README.md](examples/README.md) |
| What does the server expose? Which error codes and limits apply? | [docs/server.md](docs/server.md) |
| What exactly is the file format, and how are names encrypted? | [docs/crypto.md](docs/crypto.md) |
| How do I operate the server? Where may plaintext remain on a PC? | [deploy-server.md](docs/operations/deploy-server.md), [docs/operations/](docs/operations/), [plaintext-locations.md](docs/operations/plaintext-locations.md) |
| Why is it designed this way? | [Overall design](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md), [editor design (M2)](docs/superpowers/specs/2026-10-28-m2-editor-core-design.md), [sealed build and run (M3-A)](docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md), [dev loop (M3-B)](docs/superpowers/specs/2026-11-28-m3b-dev-loop-design.md), [Git diff and merge (M4)](docs/superpowers/specs/2026-11-29-m4-git-diff-merge-design.md), [Git history (M9)](docs/superpowers/specs/2026-12-16-m9-history-compare-design.md) |
| How was it verified? | End-to-end measurement reports in [docs/superpowers/reports/](docs/superpowers/reports/) |
| Which settings exist? | [`.env.example`](.env.example) |

Design documents, operator guides and the reference docs are written in Korean.

## Contributing

Contributions follow a design-first, small-pull-request workflow with measured verification. See [CONTRIBUTING.md](CONTRIBUTING.md). Coding agents also read [AGENTS.md](AGENTS.md).

## Security

Please do not report vulnerabilities in public issues. [SECURITY.md](SECURITY.md) explains how to report privately.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
