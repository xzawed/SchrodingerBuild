// Copies of the extension's values for test-images.mjs (item 12), which cannot import TypeScript.
// packages/ext-ui/test/docker-exec.test.ts holds each one equal to its source:
// FIXED_PATH and FIXED_EXEC_ENV and HOST_FORWARD_CLEANUP_SCRIPT in packages/ext-ui/src/container.ts,
// LIVENESS_SCRIPT in packages/ext-ui/src/docker.ts, PROBE_SCRIPT in packages/ext-ui/src/target-image.ts (the M13 target branch).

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
  'fwd=0',
  'lists=0',
  'files="/root/.gitconfig /root/.config/git/config /root/.ssh/known_hosts /root/.docker/config.json /root/.gnupg/S.gpg-agent /root/.gnupg/S.gpg-agent.* /tmp/cursor-remote-ssh-*.sock /tmp/vscode-ssh-auth-*.sock /tmp/vscode-remote-containers-*.js"',
  "socks() { for e in /proc/[0-9]*/environ; do tr '\\0' '\\n' < \"$e\" 2>/dev/null | grep -E '^(SSH_AUTH_SOCK|REMOTE_CONTAINERS_IPC)='; done; echo end; }",
  'for f in $files; do if [ -e "$f" ] || [ -L "$f" ]; then rm -f -- "$f" && n=$((n+1)); fi; done',
  'for p in /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -f -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'for p in /tmp/vscode-ah-fwd-*; do if [ -e "$p" ] || [ -L "$p" ]; then fwd=1; rm -rf -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'for p in /tmp/vscode-ah-*; do if [ -e "$p" ] || [ -L "$p" ]; then rm -rf -- "$p" 2>/dev/null && n=$((n+1)); fi; done',
  'while IFS= read -r v; do if [ "$v" = end ]; then lists=$((lists+1)); continue; fi; v=${v#*=}; case "$v" in /tmp/*|/root/*|/run/*) if [ -S "$v" ] || [ -L "$v" ]; then rm -f -- "$v" && n=$((n+1)); fi;; esac; done <<SBUILD_SOCKS',
  '$(socks)',
  'SBUILD_SOCKS',
  'for f in $files; do if [ -e "$f" ] || [ -L "$f" ]; then left=$((left+1)); fi; done',
  'for p in /tmp/vscode-ah-* /root/.gnupg/S.*; do if [ -e "$p" ] || [ -L "$p" ]; then left=$((left+1)); fi; done',
  'while IFS= read -r v; do if [ "$v" = end ]; then lists=$((lists+1)); continue; fi; v=${v#*=}; if [ -n "$v" ] && { [ -S "$v" ] || [ -L "$v" ]; }; then left=$((left+1)); fi; done <<SBUILD_SOCKS',
  '$(socks)',
  'SBUILD_SOCKS',
  '[ "$lists" = 2 ] || exit 1',
  'echo "$n $left $fwd"',
].join('\n');

const COMMAND_TOOLS = [
  'ls', 'cat', 'date', 'tr', 'cut', 'rm', 'mkdir', 'touch',
  'bash', 'base64', 'flock', 'uname', 'nohup', 'chmod', 'dirname', 'sed', 'mktemp', 'cp', 'mv', 'tar', 'gzip',
];

export const PROBE_SCRIPT = [
  'libc=',
  'if [ -r /proc/$$/maps ]; then',
  '  while IFS= read -r m; do',
  '    case "$m" in */ld-musl-*) libc=musl; break ;; */libc.so.6 | */ld-linux-*.so.* | */ld-[0-9]*.so) libc=glibc; break ;; esac',
  '  done < /proc/$$/maps',
  'fi',
  'if [ -z "$libc" ]; then for f in /lib/ld-musl-*.so.1; do if [ -e "$f" ]; then libc=musl; fi; done; fi',
  'if [ "$libc" = musl ]; then echo musl; else',
  '  v=',
  '  for f in /lib64/ld-linux-*.so.2 /lib/ld-linux-*.so.* /lib/*-linux-gnu*/ld-linux-*.so.* /usr/lib/*-linux-gnu*/ld-linux-*.so.*; do',
  '    if [ ! -e "$f" ]; then continue; fi',
  '    out=$("$f" --version 2>/dev/null) || continue',
  // The text before the first line break: the pattern holds a line break itself.
  '    line=${out%%',
  '*}',
  '    v=${line##*version }',
  '    v=${v%.}',
  '    break',
  '  done',
  '  case "$v" in [0-9]*.[0-9]*) echo "glibc $v" ;; *) echo libc-unknown ;; esac',
  'fi',
  's=0',
  'for f in /lib/libstdc++.so.6 /lib64/libstdc++.so.6 /usr/lib/libstdc++.so.6 /usr/lib64/libstdc++.so.6 /lib/*-linux-gnu*/libstdc++.so.6 /usr/lib/*-linux-gnu*/libstdc++.so.6 /usr/local/lib/libstdc++.so.6 /usr/local/lib64/libstdc++.so.6; do if [ -e "$f" ]; then s=1; fi; done',
  'if [ "$s" = 0 ]; then echo "missing libstdc++"; fi',
  `for t in ${COMMAND_TOOLS.join(' ')}; do command -v "$t" >/dev/null 2>&1 || echo "missing $t"; done`,
  'stat -c %Y / >/dev/null 2>&1 || echo "missing stat"',
  'if [ "$(echo ab | grep -oE b 2>/dev/null)" != b ] || [ -z "$(printf \'a\\0b\\0\' | grep -lz \'^b\' 2>/dev/null)" ]; then echo "missing grep"; fi',
  'sleep 0.2 2>/dev/null || echo "missing sleep"',
  'timeout 1 true 2>/dev/null || echo "missing timeout"',
  'if [ "$(printf \'a\\nb\\n\' | head -n 1 2>/dev/null)" != a ]; then echo "missing head"; fi',
  'n=0',
  'while IFS= read -r p; do',
  '  q=; rest=${p#/}; bad=0',
  '  while [ -n "$rest" ]; do',
  '    c=${rest%%/*}; q="$q/$c"',
  '    if [ -L "$q" ]; then echo "link $n"; bad=1; break; fi',
  '    case "$rest" in */*) rest=${rest#*/};; *) rest=;; esac',
  '  done',
  '  if [ "$bad" = 0 ] && { [ -e "$p" ] || [ -L "$p" ]; }; then',
  '    if [ -d "$p" ]; then',
  '      for e in "$p"/* "$p"/.[!.]* "$p"/..?*; do if [ -e "$e" ] || [ -L "$e" ]; then echo "hidden $n"; break; fi; done',
  '    else echo "hidden $n"; fi',
  '  fi',
  '  n=$((n+1))',
  'done',
  'echo done',
].join('\n');
