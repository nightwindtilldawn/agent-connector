// Personal navigation only. Never used for discovery, routing, billing or authorization.
const key = "settings.integrations.v1";

export function readIntegrations(): string[] | null {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return Array.isArray(list) && list.every((item) => typeof item === "string" && item.length) ? Array.from(new Set<string>(list)) : null;
  } catch {
    return null;
  }
}

export function firstIntegration() {
  const ids = readIntegrations();
  return ids === null ? "claude" : (ids[0] ?? "");
}

export function saveIntegrations(ids: string[]) {
  localStorage.setItem(key, JSON.stringify(ids));
}

export function moveIntegration(ids: string[], id: string, offset: -1 | 1) {
  const index = ids.indexOf(id);
  const next = index + offset;
  if (index < 0 || next < 0 || next >= ids.length) return ids;
  const ordered = ids.slice();
  ordered.splice(index, 1);
  ordered.splice(next, 0, id);
  return ordered;
}
