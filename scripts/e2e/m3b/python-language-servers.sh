# M3-B B1 (Python): basedpyright must be the only Python language server in the container. Run as
# `sh -c <this> sbuild-b1-scan`: every process of this check carries that name or this text in its command line,
# which holds the patterns below, so those processes are dropped. Each command line becomes one line (its newlines
# too), so a line of this text never stands alone.
# Exit 0: basedpyright's server runs and no other. 1: another one runs (pyright, Pylance, jedi, pylsp).
# 2: basedpyright's server is not seen, so the scan proves nothing (not started yet, or /proc unreadable).
procs=$(for f in /proc/[0-9]*/cmdline; do tr '\0\n' '  ' < "$f" 2>/dev/null; echo; done | grep -v sbuild-b1-scan)
printf '%s\n' "$procs" | grep -Ei 'pylance|pyright|jedi|pylsp' | grep -qvi basedpyright && exit 1
printf '%s\n' "$procs" | grep -qi 'detachhead\.basedpyright' || exit 2
exit 0
