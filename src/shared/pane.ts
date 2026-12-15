// Other panels publish this map via Herdr's untyped shared store.
export function paneFolder(folders: unknown, id: string | number) {
  if (!folders || typeof folders !== "object") return null;
  const item: unknown = Reflect.get(folders, id);
  if (!item || typeof item !== "object" || !("cwd" in item) || typeof item.cwd !== "string") return null;
  return { cwd: item.cwd, on: "on" in item && typeof item.on === "string" ? item.on : null };
}
