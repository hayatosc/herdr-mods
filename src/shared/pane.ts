// Other panels publish this map via Herdr's untyped shared store.
export function paneFolder(folders: unknown, id: string | number) {
  if (!folders || typeof folders !== "object") return null;
  const item: unknown = Reflect.get(folders, id);
  if (!item || typeof item !== "object" || !("cwd" in item) || typeof item.cwd !== "string") return null;
  return { cwd: item.cwd, on: "on" in item && typeof item.on === "string" ? item.on : null };
}

export const PANE_FOLDERS = "pane.folders";

export function panelLocation(host: {
  spaces(): { active: boolean; id: string; machine?: string | null; folder?: string | null }[];
  focused(): { pane: string | null; terminal: string | null; cwd: string | null } | null;
  panes(): { pane: string; mod?: string; cwd: string | null }[];
  shared(key: string): unknown;
}) {
  const space = host.spaces().find((s) => s.active);
  const f = host.focused();
  const pane = f?.pane ? host.panes().find((p) => p.pane === f.pane) : null;
  const shown = pane?.mod ? paneFolder(host.shared(PANE_FOLDERS), pane.pane) : null;
  if (shown?.cwd) return { ...shown, space: space?.id };
  if (pane?.mod === "review") return { cwd: null, on: null, space: space?.id, pendingReview: true };
  const on = f?.pane === null ? (f.terminal?.includes("/") ? (f.terminal.split("/")[0] ?? null) : null) : (space?.machine ?? null);
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
