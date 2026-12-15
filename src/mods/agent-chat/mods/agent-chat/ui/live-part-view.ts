import { View, div, type Context } from "gpui-kit";
// The generated unquoted `new` declaration describes a construct signature, not cx.new().
declare module "gpui-kit" {
  interface Context {
    "new"(Class: ViewClass, props?: ConstructorParameters<ViewClass>[0]): Entity;
  }
}

/**
 * A retained part of the chat that changes while an agent works (the status pill's elapsed
 * time, the working line, the recent output). Notifying it redraws only this part, not every
 * message of the conversation. `draw(cx)` comes from the chat view and reads its current state.
 */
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
