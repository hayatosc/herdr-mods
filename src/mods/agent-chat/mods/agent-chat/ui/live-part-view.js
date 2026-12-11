import { View, div } from "gpui-kit";

/**
 * A retained part of the chat that changes while an agent works (the status pill's elapsed
 * time, the working line, the recent output). Notifying it redraws only this part, not every
 * message of the conversation. `draw(cx)` comes from the chat view and reads its current state.
 */
export class LivePartView extends View {
  init(props) {
    this.draw = props?.draw;
  }

  update(props) {
    this.draw = props?.draw;
  }

  render(cx) {
    return this.draw?.(cx) ?? div();
  }
}
