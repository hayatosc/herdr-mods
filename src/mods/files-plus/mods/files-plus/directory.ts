import { settings, window, exec } from "herdr";
import { parseListing, LIST_SH } from "./listing.ts";
import type { Machine } from "../../../../shared/repository.ts";
export const under = (root: string, path: string) => `${root.endsWith("/") ? root : root + "/"}${path}`;
async function windowsDirectory(path: string, on: Machine) {
  // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
  // Links keep directory attributes even when dangling; check their target.
  // Other reparse points (OneDrive's folders) have no LinkType and are folders.
  // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
  const r = await exec(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" +
        path.replace(/['‘’‚‛]/g, "$&$&") +
        "'",
    ],
    { on },
  );
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const result: unknown = JSON.parse(r.stdout || "[]");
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

async function windowsListing(root: string, rels: string[], on: Machine) {
  const folders = new Map<string, Awaited<ReturnType<typeof windowsDirectory>>>(),
    missing = [];
  for (const rel of rels) {
    try {
      folders.set(rel, await windowsDirectory(rel ? under(root, rel) : root, on));
    } catch (e) {
      if (!rel) throw e;
      missing.push(rel);
    }
  }
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: root, on }).catch(() => null);
  return { top: top?.code === 0 ? top.stdout.trim() : null, folders, missing, ignored: [] };
}

/** Lists `rels` (folders relative to `root`, "" for the root) in one process. */
export async function listFolders(root: string, rels: string[], on: Machine): Promise<ReturnType<typeof parseListing>> {
  if (!on && window()?.platform === "windows" && !settings()?.wsl) return windowsListing(root, rels, on);
  let r;
  try {
    r = await exec("sh", ["-c", LIST_SH, "files", root, ...rels], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsListing(root, rels, on);
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const listing = parseListing(r.stdout, rels);
  if (listing.missing.includes("")) throw new Error("Cannot list this folder");
  return listing;
}
