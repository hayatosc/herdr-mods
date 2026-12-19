type Table = Readonly<Record<string, string>>;
interface Theme {
  DEFAULTS: { folderOpen: string; folder: string; file: string };
  EXTENSIONS: Table;
  FILE_NAMES: Table;
  FOLDERS: Table;
  LIGHT: readonly string[];
}

function index(groups: Table, prefix = "") {
  const names: Record<string, string> = Object.create(null);
  for (const [icon, aliases] of Object.entries(groups)) {
    for (const name of aliases.split(" ")) names[name] = prefix + icon;
  }
  return names;
}

export function materialIcons(mod: string, { DEFAULTS, EXTENSIONS, FILE_NAMES, FOLDERS, LIGHT }: Theme) {
  const folders = index(FOLDERS, "folder-");
  const files = index(FILE_NAMES);
  const extensions = index(EXTENSIONS);
  const light = new Set(LIGHT);
  return function iconFor(name: string, { dir = false, open = false, dark = true } = {}): string {
    const lower = name.toLowerCase();
    let icon: string | undefined;
    if (dir) {
      const folder = folders[lower];
      icon = open ? (folder ? folder + "-open" : DEFAULTS.folderOpen) : (folder ?? DEFAULTS.folder);
    } else {
      // Longest extension first, as VS Code matches `test.ts` before `ts`.
      icon = files[lower];
      for (let i = lower.indexOf("."); !icon && i >= 0; i = lower.indexOf(".", i + 1)) icon = extensions[lower.slice(i + 1)];
      icon ??= DEFAULTS.file;
    }
    return `mods/${mod}/material/${!dark && light.has(icon) ? icon + "_light" : icon}.svg`;
  };
}
