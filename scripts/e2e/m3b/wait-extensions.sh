# M3-B B1/B9: waits until every extension named in the arguments is installed in the container (Cursor or VS Code
# server), so the test and debug steps do not start before their extension exists. Then gives them time to register.
# A folder named in the server's .obsolete (uninstalled, not yet removed) does not count (Grok review of PR #112).
# Exit 0: all installed. 1: not within 15 minutes.
i=0
while [ "$i" -lt 180 ]; do
  missing=0
  for e in "$@"; do
    found=0
    for d in /root/.cursor-server/extensions/"$e"-* /root/.vscode-server/extensions/"$e"-*; do
      [ -d "$d" ] || continue
      grep -qsF "\"${d##*/}\"" "${d%/*}/.obsolete" && continue
      found=1
    done
    [ "$found" = 1 ] || missing=1
  done
  if [ "$missing" = 0 ]; then
    sleep 15
    exit 0
  fi
  i=$((i + 1))
  sleep 5
done
exit 1
