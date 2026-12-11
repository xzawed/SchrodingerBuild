#!/bin/sh
# M5-A hot reload (scripts/e2e/m3b/queue-*.json): runs a fixture server and restarts it when a source file changes.
#   sh .vscode/m3b-watch.sh <extension> <command...>
# Every second it compares the change time and size of the *.<extension> files under /workspace (build output,
# dependency and hidden folders left out). On a change it ends the server's process group, waits for it to go
# (at most 10 s, so the next one can bind the same port) and starts the command again.
# The command runs in its own process group (setsid): `go run` and `cargo run` start the server as a child.
ext=$1
shift
root=/workspace
pid=

state() {
  find "$root" \( -name target -o -name node_modules -o -name '.?*' \) -prune -o -type f -name "*.$ext" -exec stat -c '%n %y %s' {} + 2>/dev/null | sort | cksum
}

start() {
  setsid "$@" &
  pid=$!
}

stop() {
  [ -n "$pid" ] || return 0
  kill -s TERM -- "-$pid" 2>/dev/null
  i=0
  while kill -s 0 -- "-$pid" 2>/dev/null && [ "$i" -lt 100 ]; do
    sleep 0.1
    i=$((i + 1))
  done
  kill -s KILL -- "-$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  pid=
}

trap 'stop; exit 0' HUP INT TERM

last=$(state)
start "$@"
while :; do
  sleep 1
  now=$(state)
  if [ "$now" != "$last" ]; then
    last=$now
    echo "m3b-watch: change, restarting"
    stop
    start "$@"
  fi
done
