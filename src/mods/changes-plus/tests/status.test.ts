import { test } from "node:test";
import assert from "node:assert/strict";
import { changes } from "../mods/changes-plus/status.ts";
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
await test("porcelain conflicts take precedence over deletion and addition", () => {
  const files = changes(
    ["UD", "AA", "DD", "??", " D", "A ", " M"].map((x) => x + " name"),
    [],
  );
  assert.deepEqual(
    files.map((f) => f.status),
    ["U", "U", "U", "A", "D", "A", "M"],
  );
  assert.equal(files.filter((f) => f.fresh).length, 1);
});
await test("combines staged and unstaged counts without losing special filenames", () => {
  const [text, image] = changes(["AM a\tb\nc", " M __proto__"], [ok("2\t0\ta\tb\nc\0-\t-\t__proto__\0"), ok("3\t1\ta\tb\nc\0")]);
  assert.ok(text && image);
  assert.deepEqual([text.add, text.del], [5, 1]);
  assert.equal(image.binary, true);
});
await test("git failures do not produce partial counts", () =>
  assert.throws(() => changes([], [{ code: 1, stdout: "", stderr: "bad revision" }]), /bad revision/));
