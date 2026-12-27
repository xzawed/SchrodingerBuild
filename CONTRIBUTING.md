**English** | [한국어](CONTRIBUTING.ko.md)

# Contributing to SchrodingerBuild

Thank you for your interest in contributing! This guide explains how changes are proposed, built, and reviewed.

> **Security issues:** do not open a public issue or pull request. Follow [SECURITY.md](SECURITY.md) instead.

## Contents

- [Ways to contribute](#ways-to-contribute)
- [Development setup](#development-setup)
- [Workflow](#workflow)
- [Commit and pull request conventions](#commit-and-pull-request-conventions)
- [Coding guidelines](#coding-guidelines)
- [Security-sensitive changes](#security-sensitive-changes)
- [Documentation](#documentation)
- [License of contributions](#license-of-contributions)

## Ways to contribute

- **Report a bug.** Open an issue with steps to reproduce, the expected and actual behavior, and your environment (OS, Node.js version, commit).
- **Suggest a feature.** Open an issue that describes the problem you want solved before writing code.
- **Improve the documentation.** Fixes for unclear or outdated text are always welcome.
- **Submit code.** For anything beyond a small fix, please discuss it in an issue first.

## Development setup

**Requirements:** Node.js 22.12 or later, pnpm 10.32.1 (run `corepack enable` once), and Docker.

```sh
pnpm install
pnpm dev:db       # starts PostgreSQL 17 for development and tests
pnpm typecheck
pnpm build
pnpm test
```

- Server tests use a real PostgreSQL database. Each test creates and drops its own temporary database.
- To test one package: `pnpm --filter @sbuild/crypto test` or `pnpm --filter @sbuild/server test`.
- To run the server locally, see [Getting started](README.md#getting-started) in the README.
- Optional: Go, to build the guard (`packages/cli/guard`) when you package the CLI. The guard's tests run on Linux only: CI runs them, and locally you run `go test ./...` in a `golang` container. End-to-end measurements also need Cursor and VS Code; see "준비" in [`scripts/e2e/README.md`](scripts/e2e/README.md).
- AI agents read `AGENTS.md`. Claude Code also reads `CLAUDE.md`, which is the maintainer's own review and merge routine (its tools and approvals). Contributors do not need to follow it. This page has what a pull request needs; the full rules for commit titles are in `AGENTS.md`.

## Workflow

### 1. Design first

Significant features start with a design document before any code. Design documents live in `docs/superpowers/specs/`. A design document covers:

- Background and intent
- Goals, non-goals, and what would count as failure
- The impact on the threat model
- Completion criteria

When something is uncertain, prove it with a small technical spike before the main implementation. If you knowingly accept a risk, write down the risk and the reason in the design.

### 2. Plan the work

Larger designs are broken into an implementation plan in `docs/superpowers/plans/`. Each task in a plan lists the files it changes, the interfaces involved, and test-first steps:

1. Write a failing test.
2. Confirm that it fails.
3. Implement the change.
4. Confirm that the test passes.
5. Commit.

### 3. One task, one pull request

- Start each change on a new branch from the latest `master`.
- Keep pull requests small and focused on a single task.
- `master` is protected. All changes go through pull requests; never push or force-push to `master`.
- Delete the branch when its pull request is merged.

### 4. Verify by measuring, not guessing

- Before asking for review, run `pnpm test`, `pnpm typecheck`, and `pnpm build` from the repository root. Report the actual results (for example, the number of passing tests) in the pull request description.
- For deployment or configuration changes, start the stack for real and check it, for example with `docker compose` and the `/healthz` endpoint.
- If you could not run a check, say so and explain why. Never report a check as passing if it was not run.

### 5. Review

- Reviewers run the relevant tests themselves and base their verdict on the output.
- Fixes from review are added as new commits on the same pull request.

## Commit and pull request conventions

### Branch names

Use `<type>/<short-description>`, for example `feat/encrypted-file-names`, `fix/path-normalization`, or `docs/operator-guide`.

### Commit messages

Commit and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/) with a scope. The scope, the Korean summary, and the rest of the rule are in AGENTS.md under "작업 방식".

## Coding guidelines

### TypeScript

- Use `strict` mode and ESM (`"type": "module"`), with `NodeNext` module resolution. Add the `.js` extension to relative imports.
- Validate every external input at the boundary. In the server (`packages/server`) use zod for environment variables, HTTP bodies, path parameters, query strings, and command-line arguments, and `z.strictObject` when unknown fields must be rejected. zod is a dependency of the server only. The other packages use hand-written parsers: follow the one that is already there (the CLI's `packages/cli/src/args.ts`, the `targets` parser in `@sbuild/targets`, the command checks in `@sbuild/ext-protocol`), and refuse malformed input instead of guessing.
- Services receive their dependencies through constructor injection.
- HTTP errors use `HttpError` and a `{"error":"CODE"}` response body.
- Write code, identifiers, and comments in English. Add a comment only to explain a constraint the code cannot show on its own.

### Database

- Never edit an existing migration. Add a new, higher-numbered SQL file instead.
- For concurrency control, use only transaction-scoped advisory locks (`pg_advisory_xact_lock`) and row locks, so the server works behind a transaction-mode connection pooler.
- Do not depend on features specific to one hosting provider. The cloud and self-hosted deployments run the same code.

### Tests

- Tests use Vitest and live in each package's `test/**/*.test.ts`.
- Test against a real PostgreSQL database instead of mocking it.
- Cover rejection paths as well as success paths: unauthorized, expired, reused, tampered, and concurrent requests.

## Security-sensitive changes

Changes that touch cryptography, keys, tokens, authentication, or audit logging must follow these rules:

- Use only the built-in Node.js `crypto` module. Never implement cryptographic algorithms yourself.
- Never write plaintext source code or keys to disk, including caches, temporary files, and logs.
- Zero key buffers after use. Responses that contain keys must send `cache-control: no-store`.
- Never put passwords, one-time-code secrets, tokens, keys, or email addresses in logs, audit details, or error responses.
- Do not log raw error objects; a database error references the connection settings. A server startup failure logs the error name and message; a 5xx during a request logs the error name, code, and stack (AGENTS.md has the code references). The editor extensions log only the error name and the calling function names, because messages and paths can contain plaintext file names.
- Record denied requests in the audit log and test those paths. The refusals that leave no row on purpose are listed in [docs/server.md](docs/server.md), section "관리자 API" (admin API). Leaving out another one is a design decision: add it to that list with the reason.
- The encrypted file format and the path normalization rules are fixed: changing them would make existing files unreadable. Add a new format version instead, and keep the existing golden-vector tests passing.
- Never commit `.env`, `secrets/`, real keys or tokens, or temporary scripts. Use test values in tests.

## Documentation

- When you change behavior, update the related documentation (`.env.example`, `docs/`) in the same pull request.
- Only document commands and settings that you have checked against the actual files and by running them.
- The root documents are maintained in English with a Korean translation (`*.ko.md`). Please keep both in sync. Design documents and operator guides are currently written in Korean. Contributions in either English or Korean are welcome.

## License of contributions

By submitting a contribution, you agree that it is licensed under the [Apache License, Version 2.0](LICENSE), as described in section 5 of the license.
