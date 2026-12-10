import { DEFAULTS, EXTENSIONS, FILE_NAMES, FOLDERS, FOLDERS_OPEN, LIGHT } from "./material-icons.js";

/** The Material Icon Theme image for a file or folder name, as an app-home path. */
export function iconFor(name, { dir = false, open = false, dark = true } = {}) {
  const lower = name.toLowerCase();
  let icon;
  if (dir) {
    icon = (open ? FOLDERS_OPEN : FOLDERS)[lower] ?? (open ? DEFAULTS.folderOpen : DEFAULTS.folder);
  } else {
    // Longest extension first, as VS Code matches `test.ts` before `ts`.
    icon = FILE_NAMES[lower];
    for (let i = lower.indexOf("."); !icon && i >= 0; i = lower.indexOf(".", i + 1)) icon = EXTENSIONS[lower.slice(i + 1)];
    icon ??= DEFAULTS.file;
  }
  return `mods/files-plus/material/${(!dark && LIGHT[icon]) || icon}.svg`;
}
