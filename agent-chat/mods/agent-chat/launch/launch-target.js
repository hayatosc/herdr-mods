// A chat overlay can be pinned to a terminal outside the selected space.
// Resolve against the source pane, including the machine-qualified tab id.
export function launchProject(active, spaces, panes) {
  const shown = spaces.find(item => item.active);
  const shownTab = shown?.tabs.find(item => item.active);
  const pane = active?.address ? panes.find(item => item.terminal === active.address) :
    panes.find(item => item.terminal && item.focused && item.tab === shownTab?.id);
  const machineName = active?.address?.includes("/") ? active.address.split("/")[0] : null;
  const space = !active?.address ? shown : spaces.find(item =>
    (item.machine ?? null) === machineName && item.tabs.some(tab => tab.id === pane?.tab)) ??
    spaces.find(item => (item.machine ?? null) === machineName && item.id === active.space_id);
  const folder = pane?.cwd || active?.cwd || space?.folder || "";
  const machine = space?.machine ?? machineName;
  return {
    key: JSON.stringify([machine, space?.id ?? null, folder]),
    space: space?.id, machine, folder,
    name: space?.name || active?.space_name || folder.split(/[\\/]/u).filter(Boolean).pop() || "Home",
    branch: pane?.branch || space?.branch || "",
  };
}

// These interactive commands resume from their launch directory. A custom
// command can specify a different directory, server, or a noninteractive mode.
export function resumeLaunch(agent, folder) {
  if (!folder || !Array.isArray(agent?.run)) return null;
  const [binary, ...options] = agent.run;
  const executable = binary?.split(/[\\/]/u).pop().replace(/\.(exe|cmd)$/iu, "").toLowerCase();
  if ((agent.key === "antigravity" ? "agy" : agent.key) !== executable) return null;
  if (agent.key === "codex" && options.every(option => option === "--no-daemon")) {
    return [...agent.run, "resume", "--last"];
  }
  if (["claude", "grok", "pi", "opencode", "agy"].includes(executable) && !options.length) return [...agent.run, "--continue"];
  return null;
}
