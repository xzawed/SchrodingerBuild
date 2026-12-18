// Copies of the extension's values for test-images.mjs (item 12), which cannot import TypeScript.
// packages/ext-ui/test/docker-exec.test.ts holds each one equal to its source:
// FIXED_PATH and FIXED_EXEC_ENV and HOST_FORWARD_CLEANUP_SCRIPT in packages/ext-ui/src/container.ts,
// LIVENESS_SCRIPT in packages/ext-ui/src/docker.ts.

export const FIXED_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export const FIXED_EXEC_ENV = [
  '-e',
  `PATH=${FIXED_PATH}`,
  ...['LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'GCONV_PATH'].flatMap((name) => ['-e', `${name}=`]),
];

export const LIVENESS_SCRIPT = 'date +%s; stat -c %Y /run/sbuild/alive 2>/dev/null || echo -';

export const HOST_FORWARD_CLEANUP_SCRIPT = [
  'n=0',
  'left=0',
  'files="/root/.gitconfig /root/.config/git/config /root/.ssh/known_hosts /root/.docker/config.json /root/.gnupg/S.gpg-agent /root/.gnupg/S.gpg-agent.* /tmp/cursor-remote-ssh-*.sock /tmp/vscode-ssh-auth-*.sock /tmp/vscode-remote-containers-*.js"',
  "socks() { for e in /proc/[0-9]*/environ; do tr '\\0' '\\n' < \"$e\" 2>/dev/null | grep -E '^(SSH_AUTH_SOCK|REMOTE_CONTAINERS_IPC)=' | cut -d= -f2-; done; }",
  'for f in $files; do if [ -e "$f" ] || [ -L "$f" ]; then rm -f -- "$f" && n=$((n+1)); fi; done',
  'for p in /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -f -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'for p in /tmp/vscode-ah-fwd-*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'for p in /tmp/vscode-ah-*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'while IFS= read -r v; do case "$v" in /tmp/*|/root/*|/run/*) if [ -S "$v" ] || [ -L "$v" ]; then rm -f -- "$v" && n=$((n+1)); fi;; esac; done <<SBUILD_SOCKS',
  '$(socks)',
  'SBUILD_SOCKS',
  'for f in $files; do if [ -e "$f" ] || [ -L "$f" ]; then left=$((left+1)); fi; done',
  'for p in /tmp/vscode-ah-* /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then left=$((left+1)); fi; done',
  'while IFS= read -r v; do if [ -n "$v" ] && { [ -S "$v" ] || [ -L "$v" ]; }; then left=$((left+1)); fi; done <<SBUILD_SOCKS',
  '$(socks)',
  'SBUILD_SOCKS',
  'echo "$n $left"',
].join('\n');
