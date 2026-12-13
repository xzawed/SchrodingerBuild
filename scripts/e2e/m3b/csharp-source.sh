# M5-B4 B10: VS Code's C# extension fork must be the pinned VSIX and nothing else; Cursor's comes from its marketplace
# (Open VSX), any version. The reverse of rust-analyzer-source.sh. Argument 1: the pinned version
# (packages/ext-ui/pinned-resources.json, filled in by m3b.mjs), compared as text. The editor is told apart by its
# server folder. A folder named in the server's .obsolete (uninstalled, not yet removed) does not count.
# Exit 0: as expected. 1: not. 2: none installed. 3: no version given.
pin=${1:-}
[ -n "$pin" ] || exit 3
total=0
pinned=0
for d in /root/.cursor-server/extensions/muhammad-sammy.csharp-* /root/.vscode-server/extensions/muhammad-sammy.csharp-*; do
  [ -d "$d" ] || continue
  name=${d##*/}
  grep -qsF "\"$name\"" "${d%/*}/.obsolete" && continue
  total=$((total + 1))
  case "$name" in
    "muhammad-sammy.csharp-$pin" | "muhammad-sammy.csharp-$pin-"*) pinned=$((pinned + 1)) ;;
  esac
done
[ "$total" -gt 0 ] || exit 2
if [ -d /root/.vscode-server/extensions ]; then
  [ "$pinned" = "$total" ]
else
  true
fi
