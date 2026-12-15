type Table = Readonly<Record<string, string>>;
interface Theme {
  DEFAULTS: { folderOpen: string; folder: string; file: string };
  EXTENSIONS: Table;
  FILE_NAMES: Table;
  FOLDERS: Table;
  FOLDERS_OPEN: Table;
  LIGHT: Table;
}
export function materialIcons(mod: string, { DEFAULTS, EXTENSIONS, FILE_NAMES, FOLDERS, FOLDERS_OPEN, LIGHT }: Theme) {
  return function iconFor(name: string, { dir = false, open = false, dark = true } = {}): string {
    const lower = name.toLowerCase();
    let icon: string | undefined;
    if (dir) {
      icon = (open ? FOLDERS_OPEN : FOLDERS)[lower] ?? (open ? DEFAULTS.folderOpen : DEFAULTS.folder);
    } else {
      // Longest extension first, as VS Code matches `test.ts` before `ts`.
      icon = FILE_NAMES[lower];
      for (let i = lower.indexOf("."); !icon && i >= 0; i = lower.indexOf(".", i + 1)) icon = EXTENSIONS[lower.slice(i + 1)];
      icon ??= DEFAULTS.file;
    }
    return `mods/${mod}/material/${(!dark && LIGHT[icon]) || icon}.svg`;
  };
}
