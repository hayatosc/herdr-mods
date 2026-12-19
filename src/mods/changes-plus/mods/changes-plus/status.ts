import { diffPages, parseNumstat } from "../../../../shared/git-diff.ts";
import { changeStatus, worktreeEntries } from "../../../../shared/git-status.ts";

type Git = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
export type FileChange = {
  add: number;
  del: number;
  path: string;
  status: ReturnType<typeof changeStatus>;
  fresh: boolean;
  binary?: boolean;
};

// Git for Windows supplies the shell for Git aliases. Intent-to-add makes untracked
// files visible to numstat without staging any content in the user's index.
export const worktreeStats = [
  "-c",
  `alias.herdr-numstat=!set -e
d=$(mktemp -d)
trap 'rm -f "$d/index" "$d/index.lock"; rmdir "$d"' EXIT
idx=$(git rev-parse --git-path index)
if [ -f "$idx" ]; then cp "$idx" "$d/index"; fi
export GIT_INDEX_FILE="$d/index"
git -c core.hooksPath=/dev/null -c core.fsmonitor=false add -N -A
base=$(git rev-parse --verify -q HEAD || git hash-object -t tree --stdin </dev/null)
git diff "$base" --no-renames --numstat -z`,
  "herdr-numstat",
];

export async function changes(output: string, git: Git, pause: () => Promise<unknown>) {
  const { rows, limited, untracked } = worktreeEntries(output, 1000);
  const files = new Map<string, FileChange>();
  for (const [path, xy] of rows) files.set(path, { path, status: changeStatus(xy), fresh: xy === "??", add: 0, del: 0 });
  if (files.size) {
    const args =
      untracked || (await git(["rev-parse", "--verify", "HEAD"])).code !== 0
        ? worktreeStats
        : ["diff", "HEAD", "--numstat", "-z", "--no-renames"];
    await diffPages(
      "--numstat",
      async (from) => {
        const result = await git([...args, ...(from ? ["--skip-to=" + from] : []), "--"]);
        if (result.code !== 0) throw new Error(result.stderr);
        return result.stdout;
      },
      (chunk) => {
        for (const [path, stats] of Object.entries(parseNumstat(chunk))) {
          const file = files.get(path);
          if (file) Object.assign(file, stats);
        }
      },
      pause,
    );
  }
  return { files: [...files.values()], limited };
}
