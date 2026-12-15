export type Theme = Record<
  | "accent"
  | "ansi1"
  | "ansi2"
  | "background"
  | "blocked"
  | "border"
  | "chrome"
  | "dim"
  | "done"
  | "foreground"
  | "hover"
  | "input"
  | "muted"
  | "raised"
  | "selected"
  | "solid"
  | "solid_foreground"
  | "surface"
  | "working",
  Color
>;
import type { ClickEvent, Context, Color } from "gpui-kit";
import type { Program } from "herdr";
import { svg, image } from "gpui-kit";
import { Button } from "gpui-base";
import { RADIUS, TEXT } from "../../../../shared/look.ts";

const ICONS = "mods/agent-chat/icons";

export const icon = (name: string, size: number, color: Color) => svg(`${ICONS}/${name}.svg`).size(size).flex_none().text_color(color);

export function programIcon(program: Program | null | undefined, size: number, color: Color) {
  if (!program?.icon) return icon("spark", size, color);
  return program.tint ? svg(program.icon).size(size).flex_none().text_color(color) : image(program.icon).w(size).h(size).flex_none();
}

export function actionButton(t: Theme, id: string, label: string) {
  return Button.new(id)
    .h_flex()
    .justify_start()
    .tab_stop(true)
    .accessibility_label(label)
    .focus((s) => s.bg(t.selected));
}

export function chatButton(t: Theme, id: string, label: string, primary: boolean, onClick: (e: ClickEvent, cx: Context) => void) {
  return Button.new(id)
    .tab_stop(true)
    .accessibility_label(label)
    .h(30)
    .px(11)
    .items_center()
    .justify_center()
    .rounded(RADIUS.control)
    .border_1()
    .border_color(primary ? t.solid : t.input)
    .bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground)
    .text_size(TEXT.ui)
    .font_medium()
    .cursor_pointer()
    .hover((s) => s.opacity(0.88))
    .focus((s) => s.border_color(t.accent))
    .on_click(onClick)
    .child(label);
}

export function chatTheme(colors: Record<string, string>): Theme {
  function get(key: string): Color {
    const c = colors[key];
    return c?.startsWith("#") ? `#${c.slice(1)}` : "#808080";
  }
  return {
    accent: get("accent"),
    ansi1: get("ansi1"),
    ansi2: get("ansi2"),
    background: get("background"),
    blocked: get("blocked"),
    border: get("border"),
    chrome: get("chrome"),
    dim: get("dim"),
    done: get("done"),
    foreground: get("foreground"),
    hover: get("hover"),
    input: get("input"),
    muted: get("muted"),
    raised: get("raised"),
    selected: get("selected"),
    solid: get("solid"),
    solid_foreground: get("solid_foreground"),
    surface: get("surface"),
    working: get("working"),
  };
}
