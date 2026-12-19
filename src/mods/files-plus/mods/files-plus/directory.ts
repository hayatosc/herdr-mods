import { settings, window, exec } from "herdr";
import { gitRoot } from "../../../../shared/git-root.ts";
import { parseResponse } from "../../../../shared/decode.ts";
import { under } from "../../../../shared/paths.ts";
import { collectListing, entryPath, parseListing, LIST_SH, PER_FOLDER, type Listing } from "./listing.ts";
import type { Machine } from "../../../../shared/repository.ts";
async function windowsDirectory(path: string, on: Machine, skip: number) {
  // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
  // Links keep directory attributes even when dangling; check their target.
  // Other reparse points (OneDrive's folders) have no LinkType and are folders.
  // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
  const r = await exec(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -Skip ${skip} -First ${PER_FOLDER + 1} | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '` +
        path.replace(/['‘’‚‛]/g, "$&$&") +
        "'",
    ],
    { on },
  );
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const result = parseResponse(r.stdout || "[]", "directory");
  const values: unknown[] = Array.isArray(result) ? result : [result];
  return values.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("name" in entry) ||
      typeof entry.name !== "string" ||
      !("dir" in entry) ||
      typeof entry.dir !== "boolean"
    )
      throw new Error("Invalid directory listing");
    return { name: entry.name, dir: entry.dir };
  });
}

async function windowsIgnored(cwd: string, names: string[], on: Machine) {
  const ignored: string[] = [];
  for (let i = 0; i < names.length;) {
    const args = ["-c", "core.quotepath=false", "check-ignore", "--"];
    for (let length = 0; i < names.length && length < 24000;) {
      const name = "./" + names[i++];
      length += name.length + 3;
      args.push(name);
    }
    const r = await exec("git", args, { cwd, on });
    if (r.code !== 0 && r.code !== 1) throw new Error(r.stderr || "Cannot check ignored files");
    for (const path of r.stdout.split(/\r?\n/)) if (path.startsWith("./")) ignored.push(path.slice(2));
  }
  return ignored;
}

async function windowsListing(root: string, rels: string[], on: Machine, skip: number): Promise<Listing> {
  const top = await gitRoot(exec, root, on).catch(() => null);
  const folders = new Map<string, Awaited<ReturnType<typeof windowsDirectory>>>(),
    missing = [],
    ignored = [];
  for (const rel of rels) {
    const path = rel ? under(root, rel) : root;
    let entries;
    try {
      entries = await windowsDirectory(path, on, skip);
    } catch (e) {
      if (!rel) throw e;
      missing.push(rel);
      continue;
    }
    folders.set(rel, entries);
    if (top) {
      const names = await windowsIgnored(
        path,
        entries.map((entry) => entry.name),
        on,
      );
      for (const name of names) ignored.push(entryPath(rel, name));
    }
  }
  return { top, folders, missing, ignored };
}

export async function listFolders(
  root: string,
  rels: string[],
  on: Machine,
  hideIgnored: boolean,
  current: () => boolean,
  file?: string,
  previous?: ReadonlySet<string>,
) {
  let windows = !on && window()?.platform === "windows" && !settings()?.wsl;
  return collectListing(
    rels,
    hideIgnored,
    async (batch, skip) => {
      if (windows) return windowsListing(root, batch, on, skip);
      let r;
      try {
        const preview = file && !skip && batch.includes("") ? ["--preview", under(root, file)] : [];
        r = await exec("sh", ["-c", LIST_SH, "files", ...preview, "--skip", String(skip), root, ...batch], { on });
      } catch (e) {
        if (!on || !String(e).includes("cannot start sh: program not found")) throw e;
        windows = true;
        return windowsListing(root, batch, on, skip);
      }
      if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
      const listing = parseListing(r.stdout, batch);
      if (listing.missing.includes("")) throw new Error("Cannot list this folder");
      return listing;
    },
    current,
    previous,
  );
}
