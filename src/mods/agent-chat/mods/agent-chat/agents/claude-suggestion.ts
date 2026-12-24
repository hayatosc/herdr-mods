import { machineOf } from "../../../../../shared/terminal-io.ts";
import { python } from "./python-helper.ts";
import OBSERVE from "./claude_suggestion.py";

export async function claudeSuggestion(address: string, value: string) {
  const terminal = address.split("/").at(-1);
  if (!terminal || !/^t[0-9a-z]+$/u.test(terminal) || !value || value.includes("\n")) return false;
  try {
    const result = await python(machineOf(address), ["-c", OBSERVE, terminal], 3500);
    return result.code === 0 && JSON.parse(result.stdout) === value;
  } catch {
    return false;
  }
}
