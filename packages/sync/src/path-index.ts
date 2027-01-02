/** What lies right below each folder, of a set of paths. Without it every look at a folder visits every path. */
export class PathIndex {
  /** For each folder the names below it, each with the number of paths it is on. */
  private readonly folders = new Map<string, Map<string, number>>();

  /** Each path once: a second `add` of the same one needs a second `delete`. */
  add(path: string): void {
    this.count(path, 1);
  }

  delete(path: string): void {
    this.count(path, -1);
  }

  childrenOf(dir: string): Iterable<string> {
    return this.folders.get(dir)?.keys() ?? [];
  }

  hasUnder(dir: string): boolean {
    return this.folders.has(dir);
  }

  private count(path: string, by: 1 | -1): void {
    for (let at = path; at !== ''; ) {
      const slash = at.lastIndexOf('/');
      const dir = at.slice(0, Math.max(slash, 0));
      const name = at.slice(slash + 1);
      let names = this.folders.get(dir);
      if (names === undefined) this.folders.set(dir, (names = new Map()));
      const paths = (names.get(name) ?? 0) + by;
      if (paths > 0) names.set(name, paths);
      else names.delete(name);
      if (names.size === 0) this.folders.delete(dir);
      at = dir;
    }
  }
}
