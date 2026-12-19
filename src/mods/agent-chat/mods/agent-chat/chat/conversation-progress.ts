type Terminal = {
  address: string;
  parent?: string;
  name?: string;
  title?: string;
  status?: string;
  program?: { agent?: boolean; shell?: boolean; name?: string };
  report?: { app?: string; state?: string };
};
import type { Entry } from "../core/types.ts";
const states: Record<string, string> = {
  working: "Running",
  running: "Running",
  active: "Active",
  in_progress: "Running",
  complete: "Done",
  completed: "Done",
  done: "Done",
  failed: "Failed",
  error: "Failed",
  partial: "Partial",
  blocked: "Blocked",
  budget_limited: "Budget limit",
  usage_limited: "Usage limit",
  paused: "Paused",
  stopped: "Stopped",
  rejected: "Rejected",
  queued: "Queued",
  pending: "Pending",
  skipped: "Skipped",
  idle: "Idle",
  closed: "Closed",
  open: "Open",
};

function stateLabel(state: string | undefined) {
  const name = (typeof state === "string" && state.trim()) || "Unknown";
  const label = states[name];
  return typeof label === "string" ? label : name;
}

export function conversationProgress(
  active: { address: string } | null,
  entry:
    | (Pick<Entry, "progress" | "legacyGoal" | "syncMembers"> & { termParsed?: { meta: { sideChat?: boolean | undefined } } | null })
    | null,
  terminals: Terminal[],
) {
  if (!active || entry?.termParsed?.meta?.sideChat) return [];
  const goal = entry?.progress?.goal ?? entry?.legacyGoal;
  const groups: {
    id: string;
    title: string;
    summary: string;
    detail: string;
    rows: { name: string; status: string; depth?: number | undefined; detail?: string | undefined }[];
  }[] = [];
  if (goal?.objective) {
    const count = goal.total ? (goal.done ?? 0) + "/" + goal.total + " done" : "";
    const status = [stateLabel(goal.status), count, goal.skipped ? goal.skipped + " skipped" : "", goal.usage].filter(Boolean).join(" · ");
    const rows = [];
    if (goal.reason) rows.push({ name: goal.reason, status: "Reason" });
    for (const task of goal.tasks ?? []) {
      rows.push({ name: task.title, status: task.current ? "Current" : stateLabel(task.status), depth: task.depth });
    }
    if (goal.verify) rows.push({ name: goal.verify, status: "Verify" });
    rows.push({ name: goal.objective, status: "Objective" });
    groups.push({ id: "goal", title: "Goal", summary: status, detail: goal.current || goal.objective, rows });
  }

  const children = terminals.filter((term) => term.parent === active.address && (term.program?.agent || term.report?.app));
  const members = [
    ...(entry?.progress?.members ?? []),
    ...(entry?.syncMembers ?? []),
    ...children.map((term) => ({
      name: term.name || term.title || term.program?.name || term.address,
      status: term.report?.state ?? term.status,
      detail: term.address,
    })),
  ];
  if (members.length) {
    const counts = new Map<string, number>();
    const rows = members.map((m) => {
      const status = stateLabel(m.status);
      counts.set(status, (counts.get(status) ?? 0) + 1);
      return { name: m.name, status, detail: m.detail };
    });
    const order = ["Running", "Active", "Blocked", "Failed", "Queued", "Paused"];
    const rank = (state: string) => (order.includes(state) ? order.indexOf(state) : order.length);
    rows.sort((a, b) => rank(a.status) - rank(b.status));
    const summary = [...counts]
      .sort(([a], [b]) => rank(a) - rank(b))
      .map(([status, count]) => count + " " + status.toLowerCase())
      .join(" · ");
    groups.push({ id: "subagents", title: "Subagents", summary, detail: "", rows });
  }
  return groups;
}
