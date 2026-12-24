import { field, parseResponse } from "./decode.ts";
import { readScreen, TurnCompletedBeforeSend, type Recipient, type CheckInput } from "./terminal-io.ts";
import DELIVER from "./message_delivery.py";

type Result = { code: number; stdout: string; stderr: string };
type Host = {
  scope?: DeliveryScope;
  logger: { warn(...values: unknown[]): void };
  hc(args: string[]): Promise<Result>;
  exec(program: string, args: string[], options: { timeout: number }): Promise<Result>;
  writeTextFile(path: string, value: string, expected: string | null): Promise<null>;
  pause(ms: number): Promise<void>;
};

// hc send waits up to 60 seconds after the last typed key by default.
const SEND_TIMEOUT = 75_000;
const interpreters = new WeakMap<Host["exec"], ReturnType<typeof interpreter>>();

// Herdr 0.1.21 can retain views across reloads. QuickJS cannot safely trace
// a closure over a suspended send through such a view (herdr-app#1703).
class DeliverySignal {
  readonly path: string;
  private write: Host["writeTextFile"];
  private previous: string | null = null;
  private writing = Promise.resolve<null>(null);
  touched = false;

  constructor(temp: string, write: Host["writeTextFile"]) {
    this.path = `${temp}/herdr-cancel-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.write = write;
  }

  mark(value: string) {
    this.touched = true;
    const update = async () => {
      if (this.previous === "") return null;
      await this.write(this.path, value, this.previous);
      this.previous = value;
      return null;
    };
    this.writing = this.writing.then(update, update);
    return this.writing;
  }
}

export class DeliveryScope {
  private closed = false;
  private pending = new Set<DeliverySignal>();

  track(signal: DeliverySignal) {
    if (this.closed) throw new Error("The sending view closed.");
    this.pending.add(signal);
    return () => this.pending.delete(signal);
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.pending].map((signal) => signal.mark("")));
  }
}

async function interpreter(exec: Host["exec"]) {
  for (const bin of ["/usr/bin/python3", "py", "python3", "python"]) {
    const probe = await exec(
      bin,
      [
        ...(bin === "py" ? ["-3"] : []),
        "-I",
        "-X",
        "utf8",
        "-c",
        "import sys,tempfile; sys.version_info >= (3, 9) and print(tempfile.gettempdir())",
      ],
      { timeout: 6000 },
    ).catch(() => null);
    if (probe?.code === 0 && probe.stdout.trim()) return { bin, temp: probe.stdout.trimEnd() };
  }
  throw new Error("Sending needs Python 3.9 or newer on the machine running Herdr.");
}

const create = `import json,tempfile
print(json.dumps(tempfile.mkdtemp(prefix="herdr-message-")))`;

const discard = `import pathlib,sys
root=pathlib.Path(sys.argv[2])
if root.is_dir():
    for i in range(int(sys.argv[1])):
        (root/str(i)).unlink(missing_ok=True)
    root.rmdir()`;

async function connect({ hc, exec }: Host) {
  let python = interpreters.get(exec);
  if (!python) {
    python = interpreter(exec);
    interpreters.set(exec, python);
    python.catch(() => interpreters.delete(exec));
  }
  const [{ bin, temp }, status] = await Promise.all([python, hc(["server", "status", "--json"])]);
  const core = status.code === 0 && field(parseResponse(status.stdout, "Herdr server"), "core", "id");
  if (typeof core !== "string" || !core) throw new Error("Cannot identify the Herdr server.");
  const run = (...args: string[]) =>
    exec(bin, [...(bin === "py" ? ["-3"] : []), "-I", "-B", "-X", "utf8", "-c", ...args], { timeout: SEND_TIMEOUT });
  return { core, run, temp };
}

async function watchInput(host: Host, address: string, check: CheckInput | undefined, result: Promise<Result>, signal: DeliverySignal) {
  const done = result.then(
    () => true,
    () => true,
  );
  let last = Date.now();
  let changed = false;
  while (!(await Promise.race([done, host.pause(500).then(() => false)]))) {
    if (check) {
      const live = await Promise.race([done, readScreen(host.hc, address)]);
      if (typeof live === "boolean") return;
      let safe = false;
      try {
        safe = !!live.text && (await check(live.text));
      } catch {
        safe = false;
      }
      // Herdr pastes first and presses Enter after a gap. One read can see our own paste.
      if (!safe && changed) {
        await signal.mark("");
        return;
      }
      changed = !safe;
    }
    // An exec can outlive its view, including the task that observes the terminal.
    const now = Date.now();
    if (now - last >= 1500) {
      await signal.mark(String(now));
      last = now;
    }
  }
}

export async function prepareMessage(value: string, host: Host) {
  const { core, run, temp } = await connect(host);
  let count = 0,
    path = "",
    consumed = false,
    attempted = false;
  let signal: DeliverySignal | undefined;
  const remove = async (...args: string[]) => {
    // A cleanup failure cannot invalidate a delivery receipt.
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run(...args).catch(() => null);
      if (result?.code === 0) return;
    }
    host.logger.warn("Could not remove temporary Herdr message data at", args.at(-1));
  };
  const dispose = async () => {
    await Promise.all([
      signal?.touched && remove("import pathlib,sys;pathlib.Path(sys.argv[1]).unlink(missing_ok=True)", signal.path),
      path && !consumed && remove(discard, String(count), path),
    ]);
  };
  // Windows counts the quoted command, including the interpreter and WSL launcher, against 32,767 UTF-16 units.
  const budget = 26000 - DELIVER.length;
  if (value.length > budget || (value.length > budget / 2 && value.length + (value.match(/["\\]/g)?.length ?? 0) > budget)) {
    const init = await run(create);
    if (init.code) throw new Error(init.stderr.trim() || "Could not prepare a long message.");
    const folder = parseResponse(init.stdout, "message setup");
    if (typeof folder !== "string" || !folder) throw new Error("Invalid message destination.");
    path = folder;
    try {
      // writeTextFile accepts 1 MiB. One UTF-16 unit contributes at most three UTF-8 bytes.
      const size = Math.floor((1 << 20) / 3);
      for (let start = 0; start < value.length;) {
        let end = Math.min(start + size, value.length);
        if (end < value.length && /[\uD800-\uDBFF]/u.test(value[end - 1] ?? "")) end--;
        await host.writeTextFile(`${path}/${count++}`, value.slice(start, end), null);
        start = end;
      }
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  return {
    dispose,
    async send(args: string[], recipient?: Recipient, check?: CheckInput) {
      if (args[0] !== "send") return host.hc(args);
      if (!recipient || !recipient.pid || attempted || args.at(-1) !== value) throw new Error("Invalid message destination.");
      attempted = true;
      const terminal = args.at(-2);
      if (!terminal) throw new Error("Missing terminal address.");
      const params = { terminal, force: args[1] === "--force", if: args[1] === "--if" ? args[2] : undefined };
      if (check || host.scope) signal = new DeliverySignal(temp, host.writeTextFile);
      const untrack = signal && host.scope?.track(signal);
      try {
        const pending = run(
          DELIVER,
          core,
          JSON.stringify({ ...recipient, cancel: signal?.path }),
          JSON.stringify(params),
          path,
          String(count),
          ...(path ? [] : [value]),
        );
        if (signal) {
          try {
            await watchInput(host, terminal, check, pending, signal);
          } catch {
            // A lost monitor expires in the helper. Only the delivery receipt can settle this write.
            await signal.mark("").catch(() => null);
          }
        }
        const result = await pending;
        // Only the helper can certify that it stopped before issuing terminal.send.
        if (result.code === 3 && result.stdout.trim() === "turn_completed_before_send") throw new TurnCompletedBeforeSend();
        if (result.code === 0) {
          if (result.stdout.trim() !== "delivered") throw new Error("Missing delivery receipt.");
          consumed = true;
        }
        return result;
      } finally {
        untrack?.();
      }
    },
  };
}
