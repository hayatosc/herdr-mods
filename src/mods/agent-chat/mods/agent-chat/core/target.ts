import { isRecord } from "../../../../../shared/decode.ts";
import { isShellOrEditor, machineOf } from "../../../../../shared/terminal-io.ts";
import { terminalLauncher } from "../../../../../shared/terminal-owner.ts";
import type { Program, TerminalSelectionState, spaces, panes, agents, focused } from "herdr";
export type Terminal = {
  address: string;
  selection?: TerminalSelectionState["selection"];
  foreground?: { name?: string; pid?: number; cwd?: string; argv?: string[] };
  pid?: number;
  status?: string;
  labels?: Record<string, string>;
  program?: Program;
  title?: string;
  name?: string;
  cwd?: string;
  turn?: number;
  created_ms?: number;
  identity?: string;
  report?: { kind?: string; app?: string; state?: string; msg?: string };
  status_ms?: number;
  rows?: number;
  cols?: number;
  parent?: string;
};
type Host = { spaces: typeof spaces; panes: typeof panes; agents: typeof agents; focused: typeof focused; terminals: () => unknown[] };
export function isTerminal(t: unknown): t is Terminal {
  return isRecord(t) && typeof t.address === "string" && (!t.foreground || isRecord(t.foreground));
}

export function claudeProgram(terminals: unknown[]): Program {
  return (
    terminals.filter(isTerminal).find((t) => t.program?.key === "claude")?.program ?? {
      key: "claude",
      name: "Claude Code",
      icon: "icons/claude.svg",
      tint: false,
      tile: null,
      color: null,
      shell: false,
      agent: true,
    }
  );
}
export type Live = ReturnType<typeof liveSnapshot>;
export type Target = NonNullable<ReturnType<typeof targetRecord>>;
export type Stack = { id: string; active?: string };
import { detectFirstClassAgent } from "../agents/agent-detect.ts";

/** One frame's view of Herdr's live data, so a render reads a consistent world. */
export function liveSnapshot(host: Host) {
  return {
    spaces: host.spaces(),
    panes: host.panes(),
    terminals: host.terminals().filter(isTerminal),
    agents: host.agents(),
    focused: host.focused(),
  };
}

export function targetRecord(live: Live, address: string | null | undefined) {
  if (!address) return null;
  const agent = live.agents.find((a) => a.address === address);
  const pane = live.panes.find((p) => p.terminal === address);
  const term = live.terminals.find((t) => t.address === address);
  if (!agent && !pane && !term) return null;
  const fg = term?.foreground;
  const launcher = fg?.name ? terminalLauncher(term?.report?.app, fg.pid, fg.name, fg.argv) : null;

  const machine = machineOf(address);
  // Core labels hold ids local to the terminal's machine.
  const qualify = (id: string | null | undefined) => {
    if (!id || !id.includes("/")) return id && machine ? machine + "/" + id : id;
    return machineOf(id) === machine ? id : null;
  };
  const space =
    (agent ? live.spaces.find((s) => s.id === agent.space) : null) ??
    live.spaces.find((s) => s.tabs.some((tb) => tb.id === pane?.tab)) ??
    live.spaces.find((s) => s.id === qualify(term?.labels?.["herdr.space"])) ??
    null;
  const tab = space?.tabs?.find((tb) => tb.id === (agent?.tab ?? pane?.tab ?? qualify(term?.labels?.["herdr.tab"])));

  return {
    address,
    isAgent: Boolean(agent || pane?.status),
    status: term?.report?.state === "error" ? "error" : (agent?.status ?? pane?.status ?? term?.status ?? null),
    agentError: term?.report?.state === "error" && typeof term.report.msg === "string" ? term.report.msg.trim() || null : null,
    app: (!launcher?.unreported && launcher?.app) || agent?.app || pane?.app || pane?.program?.key || term?.program?.key || "",
    ...(launcher ? { launcher } : {}),
    program: agent?.program ?? pane?.program ?? term?.program ?? null,
    title: agent?.title ?? pane?.title ?? term?.title ?? "",
    terminalTitle: term?.title ?? "",
    pane: pane?.pane ?? null,
    pane_name: agent?.pane_name ?? pane?.name ?? null,
    name: term?.name ?? null,
    space_id: agent?.space ?? space?.id ?? null,
    space_name: agent?.space_name ?? space?.name ?? "",
    tab_name: agent?.tab_name ?? tab?.name ?? "",
    tab_named: Boolean(tab?.named),
    branch: pane?.branch ?? space?.branch ?? null,
    cwd: term?.foreground?.cwd ?? pane?.cwd ?? term?.cwd ?? space?.folder ?? null,
    launchCwd: term?.cwd ?? null,
    focused: Boolean(agent?.focused || pane?.focused),
    seq: agent?.seq ?? 0,
    turn: term?.turn ?? null,
    processId: term?.foreground?.pid ?? term?.pid ?? null,
    foregroundName: term?.foreground?.name ?? null,
    foregroundArgv: term?.foreground?.argv ?? [],
    createdMs: term?.created_ms ?? null,
    identity: term?.identity ?? null,
    statusKind: term?.report?.kind ?? null,
    viewStatusMs: term?.status_ms ?? null,
    rows: term?.rows ?? null,
    ...(term?.cols ? { cols: term.cols } : {}),
    reportedAt: term?.status_ms ?? agent?.since ?? null,
  };
}

/** The terminal the chat follows: an explicit prop, else the focused split of the shown tab. */
export function resolveActive(live: Live, explicitTerminal: string | null = null) {
  if (explicitTerminal) return { active: targetRecord(live, explicitTerminal), tabPanes: [], activeTabId: null };
  const space = live.spaces.find((s) => s.active) ?? live.spaces[0] ?? null;
  const tab = space?.tabs?.find((tb) => tb.active) ?? space?.tabs?.[0] ?? null;
  const activeTabId = tab?.id ?? null;
  const tabPanes = activeTabId ? live.panes.filter((p) => p.tab === activeTabId && p.terminal) : [];
  const f = live.focused;
  let chosen = null;
  if (tabPanes.length) {
    if (f?.terminal && tabPanes.some((p) => p.terminal === f.terminal)) chosen = f.terminal;
    else chosen = (live.panes.find((p) => p.tab === activeTabId && p.focused) ?? tabPanes[0])?.terminal;
  } else if (activeTabId && f?.tab === activeTabId) {
    // focused().tab is the shown tab, but its terminal can still be the last one focused
    // in another tab (a tab of mod panes only, such as Review, has none to take focus).
    const candidate = f.terminal ?? f.agent ?? null;
    const owner = candidate ? live.panes.find((p) => p.terminal === candidate) : null;
    chosen = owner && owner.tab !== activeTabId ? null : candidate;
  }
  return {
    active: targetRecord(live, chosen),
    tabPanes: tabPanes.flatMap((p) =>
      p.terminal
        ? [
            {
              address: p.terminal,
              label: p.name || p.program?.name || p.terminal,
              program: p.program,
              status: p.status,
            },
          ]
        : [],
    ),
    activeTabId,
  };
}

export function harnessIdentity(target: Target | null) {
  if (!target) return null;
  return JSON.stringify([
    target.address,
    target.app || target.program?.key || "",
    Boolean(target.isAgent),
    target.processId,
    target.createdMs,
  ]);
}

export function launcherKey(target: Target | null) {
  return target?.launcher ? JSON.stringify([target.address, target.createdMs, target.launcher]) : null;
}

export function agentKeyOf(target: Target) {
  return detectFirstClassAgent(target, { fgName: target?.foregroundName, fgArgv: target?.foregroundArgv });
}

/**
 * Decides whether a pane shows a conversation. An OSC status report can
 * outlive its process: once the pane's shell returns, an unrelated program
 * can carry the same stale report, so a report binds to the process that
 * first showed it.
 */
export class ConversationFilter {
  owners: Map<string, { stamp: string; pid: number | null }>;
  constructor() {
    this.owners = new Map<string, { stamp: string; pid: number | null }>();
  }

  accepts(target: Target | null): target is Target {
    if (!target) return false;
    const native = Boolean(target.program?.shell) || isShellOrEditor(target.foregroundName || target.foregroundArgv?.[0]);
    const reported = target.program?.agent || (!target.program && target.isAgent);
    if (reported && target.address && target.processId != null) {
      const stamp = JSON.stringify([target.app, target.reportedAt]);
      const previous = this.owners.get(target.address);
      if (native || previous?.stamp !== stamp) this.owners.set(target.address, { stamp, pid: native ? null : target.processId });
      if (native) return false;
      if (this.owners.get(target.address)?.pid === target.processId) return true;
      return Boolean(detectFirstClassAgent(null, { fgName: target.foregroundName, fgArgv: target.foregroundArgv }));
    }
    if (native) return false;
    return Boolean(
      reported ||
      detectFirstClassAgent(target.program ? { app: target.program.key } : target, {
        fgName: target.foregroundName,
        fgArgv: target.foregroundArgv,
      }),
    );
  }
}

export function findNode(node: unknown, id: string): Stack | null {
  if (!isRecord(node)) return null;
  if (node.id === id) return { id, ...(typeof node.active === "string" ? { active: node.active } : {}) };
  for (const child of Array.isArray(node.children) ? node.children : []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function cleanTitle(raw: string | null) {
  return (raw ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
}

export function targetDisplayName(target: Target | null) {
  if (!target) return "Terminal";
  if (target.pane_name) return target.pane_name;
  if (target.name) return target.name;
  const program = target.program?.name ?? "";
  const live = cleanTitle(target.title);
  const looksLikePath = /^[~/]|^[A-Za-z]:\\/.test((target.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  if (
    live &&
    live !== target.address &&
    live !== program &&
    !looksLikePath &&
    !live.includes("@") &&
    live.toLowerCase() !== (target.program?.key ?? "").toLowerCase()
  )
    return live;
  return target.space_name || program || target.address;
}
