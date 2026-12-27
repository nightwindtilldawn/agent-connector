/** Keep the engine's exact directory string as identity. Shortening is presentation only. */
export function directoryGroups<T extends { cwd?: string | null }>(sessions: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const session of sessions) {
    const path = session.cwd ?? "";
    const members = groups.get(path);
    if (members) members.push(session);
    else groups.set(path, [session]);
  }
  return groups;
}

/** Include the shortest distinguishing parent suffix. A drive or UNC root can itself be a folder. */
export function folderLabels(paths: Iterable<string>) {
  const folders = [...new Set(paths)].map((path) => {
    const parts = path.split(/[\\/]+/).filter(Boolean);
    return { path, name: parts.pop() || path || "Directory unavailable", parts };
  });
  const suffix = (parts: string[], n: number) => parts.slice(-n).join("\\");
  return new Map(
    folders.map(({ path, name, parts }) => {
      const others = folders.filter((o) => o.path !== path && o.name.toLowerCase() === name.toLowerCase());
      let n = 1;
      while (n <= parts.length && others.some((o) => suffix(o.parts, n).toLowerCase() === suffix(parts, n).toLowerCase())) n++;
      const parent = n <= parts.length ? suffix(parts, n) : others.length ? path : "";
      return [path, { name, parent, duplicate: others.length > 0 }] as const;
    }),
  );
}
