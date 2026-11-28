**English** | [한국어](README.ko.md)

# SchrodingerBuild

**Keep source code encrypted everywhere it rests — in Git, in backups, on laptops — and decrypt it only where it is being used.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Status: pre-release](https://img.shields.io/badge/status-pre--release-orange)](#roadmap)
[![Encryption: AES-256-GCM](https://img.shields.io/badge/encryption-AES--256--GCM-6f42c1)](#how-it-works)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen)](CONTRIBUTING.md)

[![Node.js ≥22.12](https://img.shields.io/badge/Node.js-%E2%89%A522.12-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![pnpm 10.32.1](https://img.shields.io/badge/pnpm-10.32.1-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![TypeScript: strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL 17](https://img.shields.io/badge/PostgreSQL-17-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](docker-compose.yml)

SchrodingerBuild encrypts every source file in a repository, regardless of language. The repository, its history, and every clone contain only ciphertext. Developers decrypt code on demand to edit it, and builds decrypt it inside short-lived containers with a one-time token. Without a valid key, the code stays encrypted.

> **Status: early development.** The cryptography library, the authentication server, the editor extension (edit, run, test, and debug inside a container), and the `sbuild` command (sealed builds and protected runs) work today. Build the extension and the command from this repository. Publishing a GitHub release uploads the VSIX. See [Roadmap](#roadmap), the [editor extension guide](docs/extension.md), and the [CLI guide](docs/cli.md).

## Contents

- [Why](#why)
- [How it works](#how-it-works)
- [Roadmap](#roadmap)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## Why

Source code leaks in ordinary ways: a repository is copied, a backup is exposed, a laptop is lost, or someone who has left the team still holds a clone. SchrodingerBuild aims to make each of those copies useless without a key, while keeping day-to-day development close to normal.

## How it works

- **Encrypted at rest.** Each file is encrypted with AES-256-GCM. The file's path is bound to its ciphertext, so moving or swapping encrypted files is detected.
- **Envelope encryption with rotating keys.** Each project has its own data keys. Data keys are wrapped by a master key, and the master key is wrapped by a root key. The master key rotates automatically, and revoking a user's access creates a new data key version for the projects they could read.
- **Central key service.** A self-hosted authentication server holds the wrapped keys. It hands keys only to authenticated members, using a password plus a one-time code (TOTP). It records security-relevant actions in an audit log.
- **Decrypt only where needed.** The goal is that plaintext exists only in memory: in the editor while a developer works, and in a temporary container during a build. Builds use a one-time, short-lived token instead of a long-lived credential.

## Roadmap

| Area | Status |
|---|---|
| Cryptography library (file format, key wrapping, path and file-name encryption) | Done |
| Authentication and key server (login with TOTP, projects and members, key rotation, account recovery, audit log) | Done |
| Self-hosted deployment with Docker Compose | Done |
| Editor integration (Cursor first, VS Code compatible): edit in a container, encrypt on save, encrypted file names | Done |
| Sealed builds and protected runs from the command line (`sbuild build`, `sbuild run`): plaintext only in tmpfs volumes, build output sealed with its own key | Done |
| Run, test, and debug inside the editor's container (Go, Python, Rust debuggers; forwarded ports on localhost only) | Done |
| Deploy credentials for unattended runs that can open build output but not source | Planned |
| Readable Git diff and merge for encrypted files | Planned |
| More languages (C#, Java, C/C++) | Planned |

## Repository layout

```
packages/
  crypto/          @sbuild/crypto        - encryption library (file format, key wrapping, paths, names)
  server/          @sbuild/server        - authentication and key server (Fastify, PostgreSQL)
  sync/            @sbuild/sync          - ciphertext repository ↔ plaintext workspace
  edit-client/     @sbuild/edit-client   - edit-session HTTP client
  ext-protocol/    @sbuild/ext-protocol  - commands shared by the two extensions
  ext-ui/          sbuild-ui             - host extension (login, container, window)
  ext-workspace/   sbuild-workspace      - container extension (sync); packaged inside sbuild-ui
  cli/             @sbuild/cli           - sbuild command: sealed build and run (M3-A); guard/ is the Go guard
images/                                    - dev container images (Go, Python) and the watchdog
docker/                                    - server container image
docker-compose.yml                         - self-hosted deployment (PostgreSQL + server)
docker-compose.dev.yml                     - PostgreSQL for local development and tests
.env.example                               - every configuration variable, with defaults and notes
docs/                                      - design documents, implementation plans, operator guides
scripts/                                   - CI and dev scripts: check-ws-version, check-dev-hooks, check-ws-bump, test-linux, and the e2e harness under scripts/e2e
spikes/                                    - discarded prototypes; not part of the workspace or the tests
```

## Getting started

### Requirements

- Node.js 22.12 or later
- pnpm 10.32.1 (run `corepack enable` once to use the pinned version)
- Docker (Docker Desktop on Windows and macOS)

### Build and test

```sh
pnpm install
pnpm dev:db       # starts PostgreSQL 17 for development and tests
pnpm typecheck
pnpm build
pnpm test
```

Server tests run against a real PostgreSQL database. Each test creates and drops its own temporary database. To test one package, use `pnpm --filter <name> test`. The name is the `name` field in that package's `package.json` (for example `@sbuild/sync` or `sbuild-ui`).

`node scripts/test-linux.mjs` runs the `@sbuild/sync`, `sbuild-workspace` and `@sbuild/cli` tests in a Linux container (Docker), including the symbolic link and file mode tests that are skipped on Windows.

### Run the server locally

The server does not load `.env` by itself; pass it with Node.js `--env-file`.

1. Copy `.env.example` to `.env`. Never commit `.env`.
2. In `.env`, set a freshly generated `ROOT_KEY` and set `MAIL_TRANSPORT=log` for development. `.env.example` explains every variable.
3. Build and start:

   ```sh
   pnpm dev:db
   pnpm build
   node --env-file=.env packages/server/dist/main.js
   ```

4. In another terminal, create the first administrator:

   ```sh
   node --env-file=.env packages/server/dist/bootstrap.js create-admin --email admin@example.com --password "<at least 12 characters>"
   ```

5. Check that the server is up: `curl http://localhost:8080/healthz` returns `{"ok":true}`.

### Self-hosted deployment

`docker-compose.yml` runs PostgreSQL and the server, with the root key supplied as a Docker secret. Put the server behind a TLS reverse proxy, and back up the root key and the database separately: losing both makes encrypted code unrecoverable. Operator details are in `.env.example` and [docs/operations/](docs/operations/).

## Documentation

- [Overall design](docs/superpowers/specs/2026-10-26-schrodinger-build-design.md): goals, threat model, key hierarchy, file format
- [Editor integration design](docs/superpowers/specs/2026-10-28-m2-editor-core-design.md) and [editor extension guide](docs/extension.md)
- [Sealed build and run design (M3-A)](docs/superpowers/specs/2026-11-27-m3a-sealed-build-run-design.md) and [CLI guide](docs/cli.md)
- End-to-end measurement reports: [M2-B1](docs/superpowers/reports/2026-11-02-m2b1-e2e.md), [M2-B2](docs/superpowers/reports/2026-11-04-m2b2-e2e.md), M2-B3 ([Windows and Cursor](docs/superpowers/reports/2026-11-05-m2b3-e2e.md), [Linux agent](docs/superpowers/reports/2026-11-09-m2b3-e2e.md)), [M2-B4 final measurement](docs/superpowers/reports/2026-11-10-m2b4-e2e.md), the [M2 completion judgment](docs/superpowers/reports/2026-11-10-m2-completion.md), and [M3-A sealed build and run](docs/superpowers/reports/2026-11-28-m3a-e2e.md)
- [Server HTTP reference](docs/server.md) and [cryptography library reference](docs/crypto.md)
- [Operator guides](docs/operations/)

Design documents and operator guides are currently written in Korean.

## Contributing

Contributions follow a design-first, small-pull-request workflow with measured verification. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Please do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md) for how to report privately.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
