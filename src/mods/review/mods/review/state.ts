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
