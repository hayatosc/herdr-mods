// Runs the transcript-lane simulator. A passing run is a search, not a proof.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const quint = join(root, "node_modules/.bin/quint");
const spec = join(here, "lane.qnt");

function simulate(args) {
  const result = spawnSync(quint, ["run", "--backend", "rust", ...args, spec], { encoding: "utf8" });
  return { code: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function expectViolation(label, args) {
  const result = simulate(args);
  if (result.code === 1 && result.out.includes("Invariant violated")) {
    console.log(`violated ${label}`);
    return;
  }
  console.error(result.out);
  throw new Error(`${label} should violate an invariant (exit ${result.code})`);
}

function expectHolds(label, args) {
  const result = simulate(args);
  if (result.code === 0) {
    console.log(`holds ${label}`);
    return;
  }
  console.error(result.out);
  throw new Error(`${label} should hold (exit ${result.code})`);
}

// Seeds found by quint run --backend rust on evaluator v0.8.0. One sample replays the trace.
const steps = ["--max-steps", "8"];
expectViolation("beforeImmediateWait inFlightReadSurvives", [
  "--main",
  "beforeImmediateWait",
  "--invariant",
  "inFlightReadSurvives",
  "--seed",
  "0xc84af47e32d7d953",
  ...steps,
]);
expectHolds("afterImmediateWait inFlightReadSurvives", [
  "--main",
  "afterImmediateWait",
  "--invariant",
  "inFlightReadSurvives",
  "--max-samples",
  "10000",
  "--max-steps",
  "12",
]);
expectViolation("afterImmediateWait forcedReadStays", [
  "--main",
  "afterImmediateWait",
  "--invariant",
  "forcedReadStays",
  "--seed",
  "0x9ffe815e9831f892",
  ...steps,
]);
expectHolds("afterGenerationCheck", [
  "--main",
  "afterGenerationCheck",
  "--max-samples",
  "10000",
  "--max-steps",
  "12",
]);
