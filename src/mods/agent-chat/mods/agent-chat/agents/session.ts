import { isResult } from "../core/types.ts";
import type { Target } from "../core/target.ts";
import type { Lookup, Result } from "../core/types.ts";
import { detectFirstClassAgent } from "./agent-detect.ts";
import { launchSessionOptions } from "./launch-options.ts";
import { pythonHelper } from "./python-helper.ts";
import { readSessionReply } from "./session-reply.ts";
import SESSION_EXTRACTOR_PY from "./session_extractor.py";

export { detectFirstClassAgent };

const runPython = pythonHelper("sessions", SESSION_EXTRACTOR_PY, 8000);

// Herdr transports the request as a single command-line argument. The fragments
// and ordered tail must leave room for metadata after JSON quoting on Windows.
function piScreenSamples(text: string | undefined, opts: { spread?: boolean } = {}) {
  const normalize = (line: string, limit = 80) =>
    line
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "")
      .slice(0, limit)
      .replace(/[\uD800-\uDBFF]$/, "");
  const unique = new Set<string>();
  let source = text || "";
  if (opts.spread) {
    let bannerIdx = -1;
    for (const m of source.matchAll(/(?:^|\n)\s*pi v\d/gi)) {
      bannerIdx = m.index + (m[0].startsWith("\n") ? 1 : 0);
    }
    if (bannerIdx >= 0) source = source.slice(bannerIdx);
    source = source.slice(-65536);
  } else {
    source = source.slice(-32768);
  }
  const lines = source.split("\n");
  const bottomLimit = opts.spread ? 16 : 32;
  let i = lines.length - 1;
  for (; i >= 0 && unique.size < bottomLimit; i--) {
    const sample = normalize(lines[i] ?? "");
    if (sample.length >= 18) unique.add(sample);
  }
  if (opts.spread && i >= 0) {
    const above = [];
    for (; i >= 0; i--) {
      const sample = normalize(lines[i] ?? "");
      if (sample.length >= 18 && !unique.has(sample)) above.push(sample);
    }
    const want = Math.min(32 - unique.size, above.length);
    for (let k = 0; k < want; k++) {
      const idx = want === 1 ? 0 : Math.floor((k * (above.length - 1)) / (want - 1));
      const sample = above[idx];
      if (sample) unique.add(sample);
    }
  }
  const piRecent: string[] = [];
  let remaining = 24 * 80;
  for (const line of lines.slice(-48).reverse()) {
    const row = normalize(line, Infinity);
    if (!row) continue;
    if (row.length > remaining || piRecent.length === 24) break;
    piRecent.unshift(row);
    remaining -= row.length;
  }
  return { piScreen: [...unique], piRecent };
}

export async function fetchAgentSession(target: Target, opts: Lookup = {}): Promise<Result> {
  const agent = opts.agent ?? detectFirstClassAgent(target, opts.termMeta);
  if (!agent) return { ok: false, error: "not a first-class agent" };
  const launch = launchSessionOptions(agent, opts.termMeta?.fgArgv);
  if (launch.piNoSession) return { ok: false, noSession: true };

  const machine = target?.address?.includes("/") ? target.address.split("/")[0] : null;
  const payload = {
    agent,
    pageReply: true,
    cwd: opts.cwd || target?.cwd || "",
    pid: opts.pid ?? null,
    conversationHint: opts.conversationHint ?? null,
    visibleTurn: opts.visibleTurn,
    copilotCommand: opts.copilotCommand,
    copilotTitle: agent === "copilot" ? /^(.{1,512}) - GitHub Copilot$/u.exec(target.terminalTitle ?? "")?.[1] : undefined,
    codexTitle: agent === "codex" ? /^(.{1,512}) \| [^|]+$/u.exec(target.terminalTitle ?? "")?.[1] : undefined,
    openCodeEnd: opts.openCodeEnd,
    openCodeHistory: opts.openCodeHistory,
    openCodeStreaming: opts.openCodeStreaming || undefined,
    openCodeTitle: agent === "opencode" && target.terminalTitle?.startsWith("OC | ") ? target.terminalTitle.slice(5, 261) : undefined,
    fingerprint: opts.fingerprint ?? [],
    ...(agent === "pi" ? piScreenSamples(opts.screenText, { spread: Boolean(opts.spreadPiScreen) }) : {}),
    ...launch,
    piLaunchCwd: agent === "pi" ? opts.termMeta?.launchCwd : undefined,
    piResumed: opts.piResumed,
    piTree: opts.piTree,
    piInfo: opts.piInfo,
    copilotLaunchCwd: agent === "copilot" ? opts.termMeta?.launchCwd : undefined,
    selectedSessionId: opts.selectedSessionId ?? null,
    lastResolvedSession: opts.lastResolvedSession ?? null,
    progressSource: agent === "pi" ? opts.progressSource : undefined,
    progressRev: agent === "pi" ? opts.progressRev : undefined,
    prevRev: opts.prevRev ?? null,
    prevSessionId: opts.prevSessionId ?? null,
    prevSessionPath: opts.prevSessionPath ?? null,
    keepPrevOnStreaming: opts.keepPrevOnStreaming ? true : undefined,
    allowDelta: opts.allowDelta ? true : undefined,
    maxTurns: opts.maxTurns ?? 40,
    searchHistory: opts.searchHistory,
    outputPage: opts.outputPage,
    activityPage: opts.activityPage,
    verifyProject: opts.verifyProject || undefined,
    createdMs: opts.createdMs ?? null,
    resetAt: opts.resetAt ?? null,
    clearedSessions: opts.clearedSessions ?? [],
    watch: opts.watch?.paths?.length
      ? { paths: opts.watch.paths, sig: opts.watch.sig ?? null, timeoutMs: opts.watch.timeoutMs ?? 0 }
      : undefined,
    feed: opts.feed,
  };

  try {
    // A watch holds the helper open until the transcript changes; a feed until its deadline.
    const held = payload.feed ? payload.feed.seconds * 1000 : payload.watch?.timeoutMs;
    // A cold read can scan a whole rollout, including outputs that are only previewed in chat.
    const res = await runPython(payload, machine, (held ?? 0) + 45000);
    const result = await readSessionReply(res, (request) => runPython(request, machine));
    if (!isResult(result)) throw new Error("Invalid session response");
    return result;
  } catch (e) {
    return { ok: false, error: String(e instanceof Error ? e.message : e) };
  }
}
