import { props, shared, setShared } from "herdr";
import type { Comment, Nav } from "./main.ts";
import { isRecord, text } from "../../../../shared/decode.ts";
export function options() {
  const v: unknown = props();
  const p = isRecord(v) ? v : {};
  return {
    file: text(p.file) || null,
    overlay: !!p.overlay,
    folder: text(p.folder),
    machine: text(p.machine) || null,
    base: text(p.base) || null,
  };
}
// Shared state, not localStorage: localStorage is per props, and a dialog's props change each time.
const STATE = "review.state";
const SOURCES = "review.sources";
export type Source = { space: string; terminal: string; cwd: string | null };
export function reviewSource(pane: string, space: string) {
  const all = state()[SOURCES];
  const entry = isRecord(all) ? all[pane] : null;
  if (!isRecord(entry) || entry.space !== space || typeof entry.terminal !== "string") return null;
  return { space, terminal: entry.terminal, cwd: text(entry.cwd) || null };
}
export function saveReviewSource(pane: string, source: Source | null | undefined, live: Set<string>) {
  const saved = state()[SOURCES];
  if (!source && !isRecord(saved)) return;
  const next = Object.fromEntries(Object.entries(isRecord(saved) ? saved : {}).filter(([id]) => live.has(id)));
  // On reload the first layout can publish an empty folder before the view has resolved its source.
  if (source && live.has(pane)) next[pane] = { ...source };
  else if (source === null) delete next[pane];
  if (JSON.stringify(next) !== JSON.stringify(saved)) store.set(SOURCES, Object.keys(next).length ? next : null);
}
export function comment(c: unknown): c is Comment {
  return (
    isRecord(c) &&
    typeof c.id === "number" &&
    typeof c.text === "string" &&
    typeof c.file === "string" &&
    typeof c.lines === "string" &&
    (c.side === "old" || c.side === "new") &&
    typeof c.start === "number" &&
    typeof c.end === "number"
  );
}
export function state() {
  const value = shared(STATE);
  return isRecord(value) ? value : {};
}
export type ReviewTarget = { address: string; process: string; child: number | null };
export function savedTarget(key: string): ReviewTarget | null {
  const value = state()[key];
  if (typeof value === "string" && value) return { address: value, process: "", child: null };
  if (!isRecord(value) || typeof value.address !== "string" || typeof value.process !== "string") return null;
  if (value.child !== null && (typeof value.child !== "number" || !Number.isSafeInteger(value.child) || value.child < 1)) return null;
  return { address: value.address, process: value.process, child: value.child };
}
export const store = {
  get(key: string, fallback: string | null) {
    const v = state()[key];
    return typeof v === "string" ? v : fallback;
  },
  flag(key: string) {
    return state()[key] === true;
  },
  nav(): Nav {
    const n = state()["review.nav"];
    return {
      hidden: isRecord(n) && n.hidden === true,
      width: isRecord(n) && typeof n.width === "number" ? n.width : 280,
      position: isRecord(n) && typeof n.position === "string" ? n.position : "left",
    };
  },
  set(key: string, value: unknown) {
    const next = { ...state() };
    if (value === null || value === "" || (Array.isArray(value) && !value.length)) delete next[key];
    else next[key] = value;
    setShared(STATE, next);
  },
};
