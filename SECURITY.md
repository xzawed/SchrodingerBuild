**English** | [한국어](SECURITY.ko.md)

# Security Policy

SchrodingerBuild exists to protect source code, so we take security reports seriously. Thank you for helping keep the project and its users safe.

## Supported versions

SchrodingerBuild is pre-release. We support the latest `master` branch and, when GitHub releases exist, the most recent release (including pre-releases). Security fixes go into `master` and ship in the next release; we do not publish separate fixes for older releases.

| Version | Supported |
|---|---|
| `master` (latest) | Yes |
| Most recent GitHub release (including pre-releases) | Yes |
| Older releases, older commits and forks | No |

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Report privately through GitHub instead:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Fill in the advisory form.

To help us confirm the issue quickly, please include:

- The affected component (for example the cryptography library, the server, or the deployment configuration) and the commit you tested
- The type of issue and its impact (for example key exposure, authentication bypass, plaintext leak, privilege escalation)
- Step-by-step reproduction, ideally with a minimal request or test case
- Any preconditions (logged in or not, role, configuration)
- A suggested fix, if you have one

Never include real secrets in a report, such as production keys, passwords, one-time-code secrets, or tokens. Reproduce with test values instead.

### What to expect

This is a small, pre-release project, so we cannot commit to fixed response times. We will:

- Acknowledge your report as soon as we can
- Keep you informed while we investigate and fix the issue
- Let you know when the fix lands on `master`
- Credit you in the advisory if you would like to be credited

Please give us a reasonable amount of time to fix the issue before you disclose it publicly.

## Scope

**In scope**

- The cryptography library (`packages/crypto`)
- The authentication and key server (`packages/server`)
- The editor extensions (`packages/ext-ui`, `packages/ext-workspace`) and the packages they bundle (`packages/sync`, `packages/edit-client`, `packages/ext-protocol`, and `packages/targets` and `packages/host-tools`, which `packages/ext-ui` bundles and `packages/ext-workspace` does not)
- The command-line tool (`packages/cli`): sealed builds, sealed tests, sealed runs, deploy credentials, and the guard (`packages/cli/guard`)
- The development container images (`images/`)
- The deployment configuration in this repository (`docker/`, `docker-compose*.yml`)

**Out of scope**

- Vulnerabilities in third-party dependencies that are already publicly known (please report those upstream)
- Problems that require an already compromised developer machine or server
- Social engineering and physical attacks
- Denial of service through traffic volume alone

## Threat model at a glance

SchrodingerBuild is designed to protect against:

- A leaked copy of a repository, its history, or its backups
- Source code left on a lost device or held by a former team member
- An attacker who has ciphertext but no key
- Reading code added after a user's access has been revoked
- Moving, swapping, or tampering with encrypted files without detection

SchrodingerBuild does **not** try to protect against:

- Someone with administrator access to a developer's machine reading process memory while code is decrypted
- An authorized developer deliberately copying the plaintext they can see
- Reverse engineering of compiled binaries
- Code that was committed in plaintext before SchrodingerBuild was adopted

### Known limitations

- While you edit, decrypted code lives only in the development container's memory (tmpfs). The editor still records some plaintext on your machine: its own state and Cursor's indexing log keep file names and search terms, and Cursor's AI chat state keeps file names and the file contents the AI read. If the editor crashes while an untitled editor holds unsaved content, that content stays in the editor's `Backups` folder. The accepted locations are listed in [`docs/operations/plaintext-locations.md`](docs/operations/plaintext-locations.md).
- Editor features that process code, such as AI assistants and third-party extensions, may read decrypted code and keep their own caches or send code to their providers. Use them according to your organization's policy.
- SchrodingerBuild does not stop Git commands that you run on the host yourself. If you put a plaintext file into the host clone and commit it with your own Git, it is committed as plaintext. A commit made in the container window is refused while a file with a plaintext name is staged.

## Guidance for operators

If you run your own server:

- Never commit `.env` or the `secrets/` directory.
- **Back up the root key and the database separately and securely.** The database holds every key only in wrapped form, and only the root key can unwrap them. If either one is lost without a backup, encrypted code cannot be recovered.
- Never expose the server over plain HTTP. Put it behind a TLS reverse proxy and enable the HTTPS-only settings described in `.env.example`.
- Use the development-only mail setting (`MAIL_TRANSPORT=log`) only for local development, because it writes account links and codes to the server log.
- Keep your deployment up to date with the latest `master`.
