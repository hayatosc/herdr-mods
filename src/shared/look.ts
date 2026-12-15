type GitColors<T> = { ansi1: T; ansi2: T; ansi4: T };
//
// Colour means something or it isn't there: theme().working, blocked and done are agent state
// only, ansi2 and ansi1 are added and removed lines (ansi1 also errors), ansi4 a modified file,
// accent is focus and the primary action.
// Everything else is foreground, muted or dim.

/** Type sizes: metadata; controls and toolbars; body text and list items; a conversation read at length; titles. */
export const TEXT = { meta: 11, ui: 12, body: 13, read: 14, title: 15 };

/** Corner radii: badges; rows, buttons and fields; cards, popovers and the composer. */
export const RADIUS = { badge: 4, control: 6, card: 10 };

/** Heights: a list row, a panel header, a toolbar of segmented controls. */
export const HEIGHT = { row: 28, bar: 32, toolbar: 36 };

/** The colour of a Git change letter: A added, D deleted, U conflicted, anything else modified. */
export function changeColor<T extends string>(t: GitColors<T>, letter: string): T {
  const key = letter === "A" ? "ansi2" : letter === "D" || letter === "U" ? "ansi1" : "ansi4";
  const color = t[key];
  if (!color) throw new Error(`Missing theme color: ${key}`);
  return color;
}
