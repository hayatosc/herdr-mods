// The look this repository's mods share. A mod folder is installed on its own, so each mod keeps
// an identical copy of this file; templates/look.js is the original and a test keeps them equal.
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
export function changeColor(t, letter) {
  if (letter === "A") return t.ansi2;
  if (letter === "D" || letter === "U") return t.ansi1;
  return t.ansi4;
}
