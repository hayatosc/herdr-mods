type GitColors<T> = { ansi1: T; ansi2: T; ansi4: T };
//
// Colour means something or it isn't there: theme().working, blocked and done are agent state
// only, ansi2 and ansi1 are added and removed lines (ansi1 also errors), ansi4 a modified file,
// accent is focus and the primary action.
// Everything else is foreground, muted or dim.

export const TEXT = { meta: 11, ui: 12, body: 13, read: 14, title: 15 };

export const RADIUS = { badge: 4, control: 6, card: 10 };

export const HEIGHT = { row: 28, bar: 32, toolbar: 36 };
export const SCROLLBAR_HEIGHT = 16;

// GPUI rounds every virtual item to a whole window pixel before adding its height to the scroll offset.
export function virtualHeight(height: number, zoom: number) {
  return Math.round(height * zoom) / zoom;
}

export function changeColor<T extends string>(t: GitColors<T>, letter: string): T {
  return letter === "A" ? t.ansi2 : letter === "D" || letter === "U" ? t.ansi1 : t.ansi4;
}
