import { svg, image } from "gpui-kit";
import { Button } from "gpui-base";
import { RADIUS, TEXT } from "../../../../shared/look.ts";

const ICONS = "mods/agent-chat/icons";

export const icon = (name, size, color) => svg(`${ICONS}/${name}.svg`).size(size).flex_none().text_color(color);

export function programIcon(program, size, color) {
  if (!program?.icon) return icon("spark", size, color);
  return program.tint ? svg(program.icon).size(size).flex_none().text_color(color) : image(program.icon).w(size).h(size).flex_none();
}

export function actionButton(t, id, label) {
  return Button.new(id)
    .h_flex()
    .justify_start()
    .tab_stop(true)
    .accessibility_label(label)
    .focus((s) => s.bg(t.selected));
}

export function chatButton(t, id, label, primary, onClick) {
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
