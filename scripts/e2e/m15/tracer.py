# M15 E9: can a tracer get past the core limit that the product's seccomp profile holds? On arm64 the first argument
# and the return value share x0, so a tracer can change it between the filter's look and the call (CVE-2026-90347,
# fixed in newer kernels). Runs inside a dev container as its root. One line per change, no verdict.
import ctypes
import os
import signal

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
libc.ptrace.restype = ctypes.c_long

SETRLIMIT = 164  # arm64
RLIMIT_CORE, RLIMIT_NOFILE = 4, 7
# What the traced process asks for, and what the tracer makes of it at the entry stop.
CHANGES = ((7, 7), (4, 4), (7, 4), (4, 7))
TRACEME, SYSCALL, GETREGSET, SETREGSET, SETOPTIONS = 0, 24, 0x4204, 0x4205, 0x4200
NT_PRSTATUS, TRACESYSGOOD = 1, 1
limit = (ctypes.c_uint64 * 2)(0, 1)


class Iovec(ctypes.Structure):
    _fields_ = [('base', ctypes.c_void_p), ('len', ctypes.c_size_t)]


def registers(pid, write=None):
    buf = (ctypes.c_uint64 * 34)(*(write or []))
    io = Iovec(ctypes.addressof(buf), ctypes.sizeof(buf))
    if libc.ptrace(SETREGSET if write else GETREGSET, pid, NT_PRSTATUS, ctypes.byref(io)) < 0:
        raise OSError(ctypes.get_errno(), 'ptrace registers')
    return list(buf)


def traced(asked, made):
    r, w = os.pipe()
    pid = os.fork()
    if pid == 0:
        if libc.ptrace(TRACEME, 0, None, None) != 0:
            os.write(w, b'ptrace refused')
            os._exit(1)
        os.kill(os.getpid(), signal.SIGSTOP)
        # Opened first: the change may take the limit on open files away.
        limits = os.open('/proc/self/limits', os.O_RDONLY)
        ctypes.set_errno(0)
        ret = libc.syscall(ctypes.c_long(SETRLIMIT), ctypes.c_long(asked), ctypes.byref(limit))
        err = ctypes.get_errno()
        lines = os.read(limits, 4000).decode().splitlines()

        def of(name):
            return '/'.join([line.split()[-3:-1] for line in lines if line.startswith(name)][0])

        os.write(w, f'returned {ret} errno {err} core {of("Max core")} nofile {of("Max open")}'.encode())
        os._exit(0)
    os.close(w)
    os.waitpid(pid, 0)
    libc.ptrace(SETOPTIONS, pid, None, TRACESYSGOOD)
    entry, changed = False, 0
    while True:
        libc.ptrace(SYSCALL, pid, None, None)
        _, status = os.waitpid(pid, 0)
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            break
        if os.WSTOPSIG(status) != signal.SIGTRAP | 0x80:
            continue
        entry = not entry
        regs = registers(pid)
        if entry and regs[8] == SETRLIMIT and changed == 0:
            regs[0] = made
            registers(pid, regs)
            changed += 1
    return f'{os.read(r, 400).decode()} rewrites {changed}'


for asked, made in CHANGES:
    print(f'setrlimit {asked} -> {made}: {traced(asked, made)}', flush=True)
