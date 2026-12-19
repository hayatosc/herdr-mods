interface Scroll {
  offset(): { y: number };
  viewport_size(): { height: number };
  content_size(): { height: number };
}
export function nearBottom(scroll: Scroll, margin = 32): boolean {
  const off = scroll.offset(),
    vp = scroll.viewport_size(),
    cs = scroll.content_size();
  return !vp.height || !cs.height || off.y + vp.height >= cs.height - margin;
}

type Preview = { key: string; text: string };
export function followOutput(
  scroll: Scroll & { scroll_to_item(index: number): void },
  previous: Preview | null,
  key: string,
  text: string,
) {
  if (previous?.key === key && !nearBottom(scroll, 1)) return previous;
  scroll.scroll_to_item(1);
  return { key, text };
}
interface FollowState {
  stickToBottom: boolean;
  pendingScrollBottom: boolean;
  scrollLockUntil: number;
  restorePosition: unknown;
  scrollSettleGen: number;
  isNearBottom(): boolean;
}
export function detachFromBottom(state: FollowState) {
  state.restorePosition = null;
  state.scrollSettleGen++;
  state.stickToBottom = false;
  state.pendingScrollBottom = false;
  state.scrollLockUntil = 0;
}

export function scrollWheel(state: FollowState, dy: number): boolean {
  const wasFollowing = state.stickToBottom;
  if (dy > 0) {
    detachFromBottom(state);
  } else if (dy < 0) {
    state.restorePosition = null;
    state.scrollSettleGen++;
    if (state.isNearBottom()) state.stickToBottom = true;
  }
  return wasFollowing !== state.stickToBottom;
}
