type Exec = (command: string, args: string[], opts: { cwd: string; on: string | null }) => Promise<{ code: number; stdout: string }>;

export async function gitRoot(exec: Exec, cwd: string, on: string | null) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
  return top.code === 0 ? top.stdout.replace(/\r?\n$/, "") : null;
}
