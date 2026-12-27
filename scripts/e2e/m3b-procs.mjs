/**
 * The processes to kill with `taskkill /T`. Windows keeps a dead parent's PID in its children and gives that PID to a
 * new process, so a parent counts only when it started no later than the child.
 */
export function processRoots(procs) {
  return procs.filter((x) => !procs.some((y) => y.pid === x.ppid && y.startedMs <= x.startedMs));
}
