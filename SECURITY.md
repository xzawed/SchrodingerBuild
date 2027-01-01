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
- Source code left on a lost device or held by a former team member. Keys they took while they had access are an exception (see [Known limitations](#known-limitations))
- An attacker who has ciphertext but no key
- Reading the contents of code added after a user's access has been revoked. File names are an exception (see [Known limitations](#known-limitations))
- Changing an encrypted file, moving it, or swapping it with a file at another path without detection. Older versions and deletions are not covered (see [Known limitations](#known-limitations))

SchrodingerBuild does **not** try to protect against:

- Anyone who can run programs as the developer, use Docker, or act as administrator on a developer's machine while code is decrypted there
- An authorized developer deliberately copying the plaintext they can see
- Reverse engineering of compiled binaries
- Code that was committed in plaintext before SchrodingerBuild was adopted

### Known limitations

- While you edit, decrypted code lives only in the development container's memory (tmpfs). The editor still records some plaintext on your machine: its own state and Cursor's indexing log keep file names and search terms, and Cursor's AI chat state keeps file names and the file contents the AI read. If the editor crashes while an untitled editor holds unsaved content, that content stays in the editor's `Backups` folder. The accepted locations are listed in [`docs/operations/plaintext-locations.md`](docs/operations/plaintext-locations.md).
- Editor features that process code, such as AI assistants and third-party extensions, may read decrypted code and keep their own caches or send code to their providers. Use them according to your organization's policy.
- SchrodingerBuild does not stop Git commands that you run on the host yourself. If you put a plaintext file into the host clone and commit it with your own Git, it is committed as plaintext. A commit made in the container window is refused while a file with a plaintext name is staged.
- Keys that a former member took while they had access keep opening what was encrypted with them: the history up to that point, and files that have not been re-encrypted yet. The key for file names does not rotate, so a former member who still receives new commits can read the names of new files, but not their contents. Revoke their Git access together with the account ([`docs/operations/offboarding.md`](docs/operations/offboarding.md)).
- An encrypted file is bound to its content and its path, not to a point in time. A return to an older version of a file, a deleted file, and a file sealed with an old key version that someone kept are not detected. Each of these takes write access to the repository, so give that access only to people who need it, revoke it together with the account, protect your branches, and review changes in the container window, which shows the decrypted diff. Once everything has been re-encrypted, destroy the old key versions: the server then gives them to nobody, so your members' extension and CLI no longer open files sealed with them. A key that someone already took is not affected. Destroying cannot be undone, and your members can then no longer open the Git history encrypted with those versions either. Read what else it costs first ([`docs/operations/offboarding.md`](docs/operations/offboarding.md)).
- The editor server and the container-side extensions are kept in two Docker volumes per editor, shared by every project on the PC. Code that runs in a dev container can change them, and later sessions of any project load them. After running code you do not trust, close the editors and remove the volumes ([`docs/extension.md`](docs/extension.md), "믿을 수 없는 코드를 돌린 뒤").
- A project's own dev image and the build Dockerfile of a target are trusted input. An untrusted image can also defeat the checks that run inside the container. Review a change to them like code before you pull it, and pin `devImage` by digest ([`docs/extension.md`](docs/extension.md), "바꾼 개발 이미지").

## Guidance for operators

If you run your own server:

- Never commit `.env` or the `secrets/` directory.
- **Back up the root key and the database separately and securely.** The database holds every key only in wrapped form, and only the root key can unwrap them. If either one is lost without a backup, encrypted code cannot be recovered. How to back up and restore, and which access to revoke again after a restore, is in [`docs/operations/deploy-server.md`](docs/operations/deploy-server.md).
- Never expose the server over plain HTTP. Put it behind a TLS reverse proxy and enable the HTTPS-only settings described in `.env.example`.
- Use the development-only mail setting (`MAIL_TRANSPORT=log`) only for local development, because it writes account links and codes to the server log.
- Keep your deployment up to date with the latest `master`.
