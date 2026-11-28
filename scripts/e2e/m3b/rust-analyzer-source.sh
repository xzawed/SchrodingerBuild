# M3-B B10: Cursor's rust-analyzer must be the pinned VSIX (0.4.3114), VS Code's must not (it comes from the
# marketplace). The editor is told apart by its server folder. Exit 0: as expected. 1: not. 2: not installed.
found=""
for d in /root/.cursor-server/extensions/rust-lang.rust-analyzer-* /root/.vscode-server/extensions/rust-lang.rust-analyzer-*; do
  [ -d "$d" ] && found="$found $d"
done
[ -n "$found" ] || exit 2
case "$found" in
  *cursor-server*) echo "$found" | grep -q 'rust-analyzer-0\.4\.3114' ;;
  *) ! echo "$found" | grep -q 'rust-analyzer-0\.4\.3114' ;;
esac
