# M3-B B10: Cursor's rust-analyzer must be the pinned VSIX and nothing else, VS Code's must not be it (it comes from
# the marketplace). Argument 1: the pinned version (packages/ext-ui/pinned-resources.json, filled in by m3b.mjs). The
# editor is told apart by its server folder. A folder named in the server's .obsolete (uninstalled, not yet removed)
# does not count. Exit 0: as expected. 1: not. 2: none installed. 3: no version given.
pin=${1:-}
[ -n "$pin" ] || exit 3
total=0
pinned=0
for d in /root/.cursor-server/extensions/rust-lang.rust-analyzer-* /root/.vscode-server/extensions/rust-lang.rust-analyzer-*; do
  [ -d "$d" ] || continue
  name=${d##*/}
  grep -qsF "\"$name\"" "${d%/*}/.obsolete" && continue
  total=$((total + 1))
  case "$name" in
    "rust-lang.rust-analyzer-$pin" | "rust-lang.rust-analyzer-$pin-"*) pinned=$((pinned + 1)) ;;
  esac
done
[ "$total" -gt 0 ] || exit 2
if [ -d /root/.cursor-server/extensions ]; then
  [ "$total" = 1 ] && [ "$pinned" = 1 ]
else
  [ "$pinned" = 0 ]
fi
