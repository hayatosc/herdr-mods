import assert from "node:assert/strict";
export function required<T>(value: T | null | undefined): T {
  assert.ok(value != null, "Expected a value in the fixture");
  return value;
}
