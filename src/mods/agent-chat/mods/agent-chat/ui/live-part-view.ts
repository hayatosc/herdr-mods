import { View, div, type Context } from "gpui-kit";
// The generated unquoted `new` declaration describes a construct signature, not cx.new().
declare module "gpui-kit" {
  interface Context {
    "new"(Class: ViewClass, props?: ConstructorParameters<ViewClass>[0]): Entity;
  }
}

export class LivePartView extends View {
  draw?: (cx: Context) => ReturnType<typeof div>;
  init(props: { draw: () => ReturnType<typeof div> }) {
    this.draw = props?.draw;
  }

  update(props: { draw: () => ReturnType<typeof div> }) {
    this.draw = props?.draw;
  }

  render(cx: Context) {
    return this.draw?.(cx) ?? div();
  }
}
