/**
 * For each session key shown, the start of its own id: at least 8 characters, and as many as it takes for no two of
 * the ids shown to look alike. The full key goes in the element's title.
 */
export function shortIds(keys: Iterable<string>): (key: string) => string {
  const ids = new Map([...keys].map((key) => [key, key.slice(key.indexOf(":") + 1)]));
  const distinct = new Set(ids.values()).size;
  const longest = Math.max(0, ...[...ids.values()].map((id) => id.length));
  let length = 8;
  while (length < longest && new Set([...ids.values()].map((id) => id.slice(0, length))).size < distinct) length++;
  return (key) => {
    const id = ids.get(key) ?? key.slice(key.indexOf(":") + 1);
    return id.length > length ? `${id.slice(0, length)}…` : id;
  };
}
