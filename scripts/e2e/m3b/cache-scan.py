# M3-B B4: looks for the canaries (one per line on standard input) in dependency cache folders (arguments).
# Raw bytes and names, then inside archives, told apart by their first bytes rather than their names: pip's HTTP
# cache keeps wheels without an extension. Zip (.whl, Go module zips), gzip-compressed tar (.crate, .tar.gz) and plain
# gzip bodies (index responses) are opened, nested ones too.
# Exit 0: none found. 1: found. 2: no pattern. 3: none found, but something could not be read or unpacked.
# 4: a folder is missing. 5: the folders hold no file at all, so nothing was scanned (Cursor Bugbot on PR #106: an
# empty or missing cache passed as clean).
# Prints nothing: the harness discards the output and compares the exit code only.
import gzip
import io
import os
import sys
import tarfile
import zipfile

PATTERNS = [line.strip().encode() for line in sys.stdin.read().splitlines() if line.strip()]
if not PATTERNS:
    sys.exit(2)

MAX_DEPTH = 3


def has(data):
    return any(p in data for p in PATTERNS)


def unpacked(data, depth):
    """True when an archive in data holds a pattern. Raises when data looks like an archive but cannot be opened."""
    if depth > MAX_DEPTH:
        return False
    if data[:4] == b'PK\x03\x04':
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            for name in archive.namelist():
                member = archive.read(name)
                if has(name.encode()) or has(member) or unpacked(member, depth + 1):
                    return True
        return False
    if data[:2] == b'\x1f\x8b':
        try:
            with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as archive:
                for member in archive:
                    if has(member.name.encode()):
                        return True
                    if member.isfile():
                        f = archive.extractfile(member)
                        body = f.read() if f is not None else b''
                        if has(body) or unpacked(body, depth + 1):
                            return True
            return False
        except tarfile.TarError:
            plain = gzip.decompress(data)
            return has(plain) or unpacked(plain, depth + 1)
    return False


found = False
unreadable = False
files = 0
for root in sys.argv[1:]:
    if not os.path.isdir(root):
        sys.exit(4)
    for folder, dirs, names in os.walk(root):
        if any(has(n.encode()) for n in dirs + names):
            found = True
        for name in names:
            files += 1
            try:
                with open(os.path.join(folder, name), 'rb') as f:
                    data = f.read()
            except OSError:
                unreadable = True
                continue
            if has(data):
                found = True
                continue
            try:
                if unpacked(data, 0):
                    found = True
            except Exception:
                unreadable = True
if found:
    sys.exit(1)
if files == 0:
    sys.exit(5)
sys.exit(3 if unreadable else 0)
