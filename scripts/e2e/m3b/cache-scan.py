# M3-B B4: looks for the canaries (one per line on standard input) in dependency cache folders (arguments).
# Raw bytes and names, then inside .crate/.tar.gz/.tgz (tarfile) and .zip/.whl (zipfile) archives.
# Exit 0: none found. 1: found. 2: no pattern. 3: none found, but something could not be read or unpacked.
# Prints nothing: the harness discards the output and compares the exit code only.
import io
import os
import sys
import tarfile
import zipfile

PATTERNS = [line.strip().encode() for line in sys.stdin.read().splitlines() if line.strip()]
if not PATTERNS:
    sys.exit(2)


def has(data):
    return any(p in data for p in PATTERNS)


def in_tar(data):
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:*') as archive:
        for member in archive:
            if has(member.name.encode()):
                return True
            if member.isfile():
                f = archive.extractfile(member)
                if f is not None and has(f.read()):
                    return True
    return False


def in_zip(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        for name in archive.namelist():
            if has(name.encode()) or has(archive.read(name)):
                return True
    return False


found = False
unreadable = False
for root in sys.argv[1:]:
    for folder, dirs, files in os.walk(root):
        if any(has(n.encode()) for n in dirs + files):
            found = True
        for name in files:
            path = os.path.join(folder, name)
            try:
                with open(path, 'rb') as f:
                    data = f.read()
            except OSError:
                unreadable = True
                continue
            if has(data):
                found = True
                continue
            lower = name.lower()
            try:
                if lower.endswith(('.crate', '.tar.gz', '.tgz')):
                    found = in_tar(data) or found
                elif lower.endswith(('.zip', '.whl')):
                    found = in_zip(data) or found
            except Exception:
                unreadable = True
sys.exit(1 if found else 3 if unreadable else 0)
