import { div, image, svg } from "gpui-kit";
import { Button, h_flex, v_flex, Textarea, TextareaState } from "gpui-base";
import { checking, knownAgents, panes, run, shared, setShared, spaces, window } from "herdr";
import { ComposerState } from "./composer-state.js";
import { launchProject, resumeLaunch } from "./launch-project.js";

const icon = (name, size, color) =>
  svg(`mods/agent-chat/icons/${name}.svg`).size(size).flex_none().text_color(color);

function button(t, id, label) {
  return Button.new(id).tab_stop(true).accessibility_label(label).cursor_pointer()
    .focus(style => style.bg(t.selected));
}

function currentProject(active) {
  return launchProject(active, spaces(), panes());
}

function sameDraft(a, b) {
  return a?.value === b?.value && a?.range?.start === b?.range?.start && a?.range?.end === b?.range?.end;
}

function agentIcon(agent, size, color) {
  if (!agent?.icon) return icon("spark", size, color);
  return agent.tint ? svg(agent.icon).size(size).flex_none().text_color(color)
    : image(agent.icon).size(size).flex_none();
}

export class ChatLauncher {
  constructor(resolveTarget, isConversationTarget) {
    this.resolveTarget = resolveTarget;
    this.isConversationTarget = isConversationTarget;
    this.store = new ComposerState(checking() ? null : localStorage);
    this.catalogs = new Map();
    this.starter = this.makeEditor("Describe what you want to work on…");
    this.transfer = this.makeEditor("Add the context to share with the next agent…");
  }

  makeEditor(placeholder) {
    const editor = TextareaState.new({ rows: 2, placeholder });
    editor.set_auto_grow(2, 5);
    editor.on("change", (_e, cx) => {
      if (editor !== this.task) return;
      this.saveTask();
      if (this.unsyncedDraft && !this.draftTimer && !checking()) {
        this.draftTimer = true;
        cx.timer.after(250, () => { this.draftTimer = false; this.publishTask(); });
      }
      const empty = !editor.value().trim();
      if (empty !== this.lastEmpty) cx.notify();
    });
    editor.on("focus", (_e, cx) => { if (editor === this.task) { this.focused = true; cx.notify(); } });
    editor.on("blur", (_e, cx) => {
      if (editor === this.task) {
        this.focused = false;
        this.saveTask();
        this.publishTask();
        cx.notify();
      }
    });
    return editor;
  }

  get task() { return this.handoff ? this.transfer : this.starter; }

  focus() { this.task.focus(); }

  saveTask() {
    if (!this.project || this.handoff) return;
    const draft = { value: this.task.value(), range: this.task.selected_range() };
    if (sameDraft(draft, this.lastDraft)) return;
    draft.editedAt = Date.now();
    this.lastDraft = draft;
    this.unsyncedDraft = { key: this.project.key, draft };
    this.store.write("draft", `launch/${this.project.key}`, draft);
  }

  publishTask() {
    // The stack and the launcher dialog have different localStorage scopes.
    // Keep typing local and publish the latest edit to their shared project.
    if (!this.unsyncedDraft || checking()) return;
    const { key, draft } = this.unsyncedDraft;
    this.unsyncedDraft = null;
    const id = `agent-chat.launcher.draft.${key}`;
    if ((shared(id)?.editedAt ?? 0) <= draft.editedAt) setShared(id, draft);
  }

  selectProject(project, cx) {
    const sharedDraft = shared(`agent-chat.launcher.draft.${project.key}`);
    if (this.project?.key === project.key) {
      if (this.handoff || this.unsyncedDraft || !sharedDraft || sameDraft(sharedDraft, this.lastDraft) ||
          (sharedDraft.editedAt ?? 0) < (this.lastDraft?.editedAt ?? 0)) return;
    } else {
      this.leaveHandoff();
      this.saveTask();
      this.publishTask();
      this.project = project;
      this.failure = null;
      this.more = false;
    }
    const local = this.store.read("draft", `launch/${project.key}`);
    const draft = !sharedDraft || local?.editedAt > sharedDraft.editedAt ? local : sharedDraft;
    if (local && draft === local && !sameDraft(local, sharedDraft)) {
      this.unsyncedDraft = { key: project.key, draft: { ...local, editedAt: local.editedAt ?? 0 } };
    }
    this.lastDraft = draft ?? { value: "", range: { start: 0, end: 0 } };
    this.task.set_value(draft?.value ?? "");
    if (draft?.range && !checking()) cx.timer.after(0, () => {
      if (!this.handoff && this.project?.key === project.key && this.task.value() === draft.value) {
        this.task.set_selected_range(draft.range);
      }
    });
  }

  offerHandoff(active, text, sourceProgramKey, cx) {
    if (!active?.address || !text?.trim()) return;
    this.selectProject(currentProject(active), cx);
    this.saveTask();
    this.handoff = {
      address: active.address,
      sourceKeys: [sourceProgramKey, active.program?.key, active.app].filter(Boolean),
      selectedKey: null,
    };
    this.active = active;
    this.failure = null;
    this.more = false;
    this.transfer.set_value(text);
    this.transfer.set_selected_range({ start: 0, end: 0 });
    this.focus();
    cx.notify();
  }

  leaveHandoff() {
    if (!this.handoff) {
      this.publishTask();
      return;
    }
    this.handoff = null;
    this.transfer.set_value("");
    this.focused = false;
    this.failure = null;
    this.more = false;
  }

  load(machine, cx) {
    if (checking() || this.catalogs.get(machine)?.loading) return;
    const machineKey = JSON.stringify(machine);
    const previous = this.catalogs.get(machine)?.agents ?? shared(`agent-chat.launcher.catalog.${machineKey}`);
    const entry = { agents: Array.isArray(previous) ? previous : [], loading: true };
    this.catalogs.set(machine, entry);
    cx.spawn(async cx => {
      try {
        const choices = await knownAgents({ on: machine });
        entry.agents = choices.filter(a => a.installed && Array.isArray(a.run) && a.run.length);
        setShared(`agent-chat.launcher.catalog.${machineKey}`, entry.agents);
      } catch (e) {
        entry.error = String(e?.message ?? e);
      } finally {
        entry.loading = false;
        entry.checkedAt = Date.now();
        cx.notify();
      }
    });
  }

  selected(project) {
    const agents = this.catalogs.get(project.machine)?.agents ?? [];
    const local = shared(`agent-chat.launcher.agent.${project.key}`);
    const machineKey = JSON.stringify(project.machine);
    const fallback = shared(`agent-chat.launcher.agent-machine.${machineKey}`) ?? this.store.read("launcher-agent", machineKey);
    const byKey = key => agents.find(agent => agent.key === key);
    const preferredAgent = byKey(local) ?? byKey(fallback);
    if (this.handoff) {
      const picked = agents.find(agent => agent.key === this.handoff.selectedKey);
      if (picked) return picked;
      const other = agent => !this.handoff.sourceKeys.includes(agent.key) &&
        !this.handoff.sourceKeys.includes(agent.run[0]);
      if (preferredAgent && other(preferredAgent)) return preferredAgent;
      return agents.find(other) ?? agents[0] ?? null;
    }
    const source = this.isConversationTarget(this.active) ? this.active : null;
    return byKey(local) ?? byKey(source?.program?.key) ?? byKey(source?.app) ?? byKey(fallback) ?? agents[0] ?? null;
  }

  start(cx, resume = false) {
    const project = this.project;
    if (!project || checking() || this.pending) return;
    const target = this.resolveTarget();
    if (target?.address !== this.active?.address || currentProject(target).key !== project.key) return;
    const catalog = this.catalogs.get(project.machine);
    if (!catalog || catalog.loading || catalog.error) return;
    const agent = this.selected(project);
    if (!agent) return;
    const argv = resume ? resumeLaunch(agent, project.folder) : agent.run;
    if (!argv || (resume && this.handoff)) return;
    const prompt = resume ? "" : this.task.value();
    if (this.handoff && (!prompt.trim() || this.handoff.address !== this.active?.address)) return;
    const args = { argv };
    if (prompt.trim()) args.task = prompt;
    if (project.folder) args.folder = project.folder;
    if (resume) this.saveTask();
    try {
      this.pending = agent.name;
      if (project.space) run("tab.new", { ...args, space: project.space });
      else run("space.new", { ...args, machine: project.machine ?? "" });
    } catch (e) {
      this.pending = null;
      this.failure = String(e?.message ?? e);
      cx.notify();
      return;
    }
    this.failure = null;
    // Creating a tab is acknowledged before its CLI starts. The host's
    // interactive shell can stay alive even if the CLI immediately exits.
    if (prompt.trim()) setShared(`agent-chat.launcher.previous.${project.key}`, prompt);
    if (this.handoff) this.leaveHandoff();
    else if (!resume) {
      this.task.set_value("");
      this.lastDraft = { value: "", range: null, editedAt: Date.now() };
      this.store.write("draft", `launch/${project.key}`, this.lastDraft);
      this.unsyncedDraft = { key: project.key, draft: this.lastDraft };
    }
    this.publishTask();
    this.onStart?.(cx);
    cx.timer.after(1500, cx => { this.pending = null; cx.notify(); });
    cx.notify();
  }

  restorePrevious(project, cx) {
    const key = `agent-chat.launcher.previous.${project.key}`;
    const text = shared(key);
    if (this.project?.key !== project.key || this.handoff || this.pending ||
        this.task.value().trim() || !text) return;
    this.task.set_value(text);
    this.task.set_selected_range({ start: text.length, end: text.length });
    this.saveTask();
    this.publishTask();
    setShared(key, null);
    this.focus();
    cx.notify();
  }

  agentChoice(t, agent, selected, project) {
    const chosen = agent.key === selected?.key;
    return button(t, `launcher-agent-${agent.key}`, agent.name).selected(chosen)
      .disabled(Boolean(this.pending)).h(32).px(10).gap(6).items_center()
      .rounded(8).border_1().border_color(chosen ? t.accent : t.border)
      .bg(chosen ? t.selected : t.surface).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (this.project?.key !== project.key || this.pending) return;
        if (this.handoff) this.handoff.selectedKey = agent.key;
        else {
          setShared(`agent-chat.launcher.agent.${project.key}`, agent.key);
          setShared(`agent-chat.launcher.agent-machine.${JSON.stringify(project.machine)}`, agent.key);
        }
        this.failure = null;
        cx.notify();
      })
      .child(agentIcon(agent, 15, chosen ? t.foreground : t.muted))
      .child(div().text_size(12.5).font_medium().text_color(chosen ? t.foreground : t.muted).child(agent.name))
      .when(chosen, el => el.child(icon("check", 12, t.accent)));
  }

  render(t, active, cx, { onStart, onCancel } = {}) {
    const project = currentProject(active);
    if (this.handoff && this.handoff.address !== active?.address) this.leaveHandoff();
    this.active = active;
    this.onStart = onStart;
    this.selectProject(project, cx);
    const last = this.catalogs.get(project.machine);
    if (!last || (!last.loading && !last.error && Date.now() - last.checkedAt >= 300000)) this.load(project.machine, cx);
    const entry = this.catalogs.get(project.machine) ?? { agents: [], loading: true };
    const selected = this.selected(project);
    const compact = this.width > 0 && this.width < 420;
    const limit = compact ? 3 : 5;
    const visible = this.more ? entry.agents : entry.agents.slice(0, limit);
    if (selected && !visible.includes(selected)) visible[visible.length - 1] = selected;
    const scope = [project.name, project.branch, project.machine].filter(Boolean).join("  ·  ");
    this.lastEmpty = !this.task.value().trim();
    const canLaunch = Boolean(selected && !entry.loading && !entry.error && !this.pending);
    const canStart = canLaunch && (!this.handoff || !this.lastEmpty);
    const startLabel = this.pending ? "Starting…" : this.handoff ? "Start handoff" : "Start chat";
    const resume = !this.handoff && resumeLaunch(selected, project.folder);
    const canRestore = !this.handoff && this.lastEmpty && !this.pending && shared(`agent-chat.launcher.previous.${project.key}`);
    const status = entry.loading ? "Checking installed agents…"
      : entry.error ? `Could not check agents on ${project.machine || "this machine"}. ${entry.error}`
      : `No coding agents installed on ${project.machine || "this machine"}.`;
    return v_flex().id("chat-launcher").flex_1().min_h(0).w_full().min_w(0)
      .key_context("AgentChatLauncher")
      .on_action("agent-chat-start", (_e, cx) => { this.start(cx); cx.stop_propagation(); })
      .overflow_y_scrollbar().items_center().px(compact ? 14 : 28).py(18)
      .on_size_change((size, cx) => {
        const narrow = size.width < 420;
        const changed = narrow !== (this.width > 0 && this.width < 420);
        this.width = size.width;
        if (changed) cx.notify();
      })
      .on_key_down((e, cx) => {
        if (e.key === "escape" && onCancel) {
          onCancel(cx);
          cx.stop_propagation();
        }
      })
      .child(v_flex().w_full().max_w(596).min_w(0).flex_none().my_auto().gap(14)
        .child(v_flex().gap(7)
          .child(h_flex().gap(6).items_center().min_w(0).tooltip(project.folder || project.name)
            .child(icon("file", 14, t.dim))
            .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(t.muted).child(scope)))
          .child(div().text_size(compact ? 24 : 32).font_semibold().text_color(t.foreground)
            .child(this.handoff ? "Hand off this conversation" : "Start a conversation")))
        .child(v_flex().rounded(14).border_1().border_color(this.focused ? t.accent : t.input)
          .bg(t.surface).px(14).pt(14).pb(10).gap(12)
          .child(Textarea.new(this.task).w_full().text_size(15).text_color(t.foreground)
            .accessibility_label(this.handoff ? "Handoff message" : "First message"))
          .child(h_flex().items_center().min_w(0).justify_between().gap(6)
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
              .child(compact ? "" : (window()?.platform === "macos" ? "⌘ Enter" : "Ctrl+Enter")))
            .when(Boolean(onCancel), el => el.child(button(t, "launcher-cancel", "Cancel").px(7).py(5)
              .text_size(12).text_color(t.muted).cursor_pointer().on_click((_e, cx) => onCancel(cx)).child("Cancel")))
            .child(button(t, "launcher-start", startLabel).disabled(!canStart).flex_none().h(30).px(11).gap(6).items_center().rounded(8)
              .bg(canStart ? t.solid : t.raised).text_color(canStart ? t.solid_foreground : t.dim)
              .when(canStart, el => el.cursor_pointer().hover(s => s.opacity(0.85)).on_click((_e, cx) => this.start(cx)))
              .child(icon(this.pending ? "turns" : "send", 13, canStart ? t.solid_foreground : t.dim))
              .child(div().text_size(12.5).font_semibold()
                .child(startLabel)))))
        .when(Boolean(entry.agents.length), el => el.child(h_flex().w_full().min_w(0).gap(6).flex_wrap()
          .children(visible.map(agent => this.agentChoice(t, agent, selected, project)))
          .when(entry.agents.length > limit, row => row.child(button(t, "launcher-more", this.more ? "Show fewer agents" : "Show all agents").h(32).px(8)
            .flex().items_center().rounded(7).text_size(12).text_color(t.muted).cursor_pointer()
            .hover(s => s.bg(t.hover)).on_click((_e, cx) => { this.more = !this.more; cx.notify(); })
            .child(this.more ? "Show fewer" : `+${entry.agents.length - limit} more`)))))
        .when(entry.loading || !entry.agents.length || Boolean(entry.error), el => el.child(h_flex().w_full().min_w(0).items_center().gap(8)
          .child(div().flex_1().min_w(0).text_size(12).text_color(entry.error ? t.blocked : t.muted).child(status))
          .when(!entry.loading, row => row.child(button(t, "launcher-retry", "Check installed agents again").flex_none().px(9).py(5).rounded(6)
            .bg(t.raised).text_size(12).text_color(t.foreground).cursor_pointer()
            .on_click((_e, cx) => { this.load(project.machine, cx); cx.notify(); }).child("Check again")))))
        .when(!this.handoff && this.lastEmpty && (Boolean(selected) || Boolean(canRestore)) && !this.pending, el => el.child(
          h_flex().min_w(0).items_center().gap(8).flex_wrap()
          .when(Boolean(canRestore), row => row.child(button(t, "launcher-restore", "Restore last launch message")
            .px(5).py(3).rounded(5).text_size(11.5).text_color(t.accent).hover(s => s.bg(t.hover))
            .on_click((_e, cx) => this.restorePrevious(project, cx)).child("Restore last message")))
          .when(Boolean(selected), row => row.children([
            ["Explore project", "Explain how this project is organized and where I should start reading."],
            ["Review changes", "Review my current working-tree changes and point out issues with file references."],
          ].map(([label, prompt]) => button(t, `launcher-prompt-${label}`, label).items_center()
            .gap(4).px(5).py(3).rounded(5).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              if (this.project?.key !== project.key || this.task.value().trim()) return;
              this.task.set_value(prompt);
              this.task.set_selected_range({ start: prompt.length, end: prompt.length });
              this.saveTask();
              this.focus();
              cx.notify();
            })
            .child(div().text_size(11.5).text_color(t.muted).child(label))
            .child(icon("chevron-right", 11, t.dim)))))
        ))
        .when(Boolean(resume), el => el.child(h_flex().child(
          button(t, "launcher-resume", `Resume last ${selected.name} chat`).disabled(!canLaunch)
            .px(5).py(4).gap(6).items_center().rounded(5).text_size(12).text_color(canLaunch ? t.accent : t.dim)
            .hover(style => style.bg(t.hover)).tooltip(`Resume the most recent ${selected.name} conversation in ${project.folder}`)
            .on_click((_e, cx) => {
              if (this.project?.key === project.key && this.selected(project)?.key === selected.key) this.start(cx, true);
            }).child(icon("turns", 13, canLaunch ? t.accent : t.dim)).child("Resume last chat"))))
        .when(Boolean(this.failure), el => el.child(div().text_size(12).text_color(t.blocked).child(this.failure))));
  }
}
