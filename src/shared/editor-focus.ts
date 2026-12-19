// All mod copies share the VM. Opening an overlay runs init before the old input's blur event.
const slot = Symbol.for("herdr-mods.focusedEditor");
const live: typeof globalThis & { [slot]?: string } = globalThis;

export class DialogFocus {
  private previous: string | undefined;

  openDialog() {
    this.previous = live[slot];
  }

  close() {
    const previous = this.previous;
    this.previous = undefined;
    return live[slot] ? null : previous;
  }
}

export class EditorFocus extends DialogFocus {
  private last: { command: string; scope: string; field: string } | null = null;

  focus(mod: "agent-chat" | "changes-plus", scope: string, field: string) {
    const command = mod + ".restore-editor-" + Math.random().toString(36).slice(2);
    this.last = { command, scope, field };
    live[slot] = command;
  }

  blur(field: string) {
    if (this.last?.field === field && live[slot] === this.last.command) delete live[slot];
  }

  override close() {
    if (this.last) this.blur(this.last.field);
    this.last = null;
    return super.close();
  }

  accepts(mod: "agent-chat" | "changes-plus", command: string, scope: string) {
    return !live[slot] && this.last?.command === mod + "." + command && this.last.scope === scope;
  }
}
