import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, theme, run } from "herdr";

// Herdr types theme values as strings, but GPUI requires hex colours.
function color(value: string | undefined): `#${string}` {
  if (value?.startsWith("#")) return `#${value.slice(1)}`;
  throw new Error(`Expected a theme colour, got ${value}`);
}

export default class Panel extends View {
  render() {
    const t = theme();
    const list = agents();
    return v_flex()
      .size_full()
      .bg(color(t.chrome))
      .p(10)
      .gap(6)
      .text_size(13)
      .child(div().font_semibold().text_color(color(t.foreground)).child("__NAME__"))
      .children(
        list.length === 0
          ? [div().text_color(color(t.dim)).child("No agents running")]
          : list.map((a) =>
              h_flex()
                .id(`agent-${a.address}`)
                .gap(8)
                .px(6)
                .py(4)
                .rounded(4)
                .hover((s) => s.bg(color(t.hover)))
                .on_click(() => run("agent.focus", { terminal: a.address }))
                .child(
                  div()
                    .w(8)
                    .h(8)
                    .rounded(4)
                    .bg(color(t[a.status] ?? t.unknown)),
                )
                .child(
                  div()
                    .flex_1()
                    .truncate()
                    .text_color(color(a.focused ? t.foreground : t.muted))
                    .child(a.pane_name ?? a.title),
                )
                .child(div().text_color(color(t.dim)).child(a.space_name)),
            ),
      );
  }
}
