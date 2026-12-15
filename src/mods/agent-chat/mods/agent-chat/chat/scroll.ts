interface Scroll {
  offset(): { y: number };
  viewport_size(): { height: number };
  content_size(): { height: number };
}
export function nearBottom(scroll: Scroll): boolean {
  const off = scroll.offset(),
    vp = scroll.viewport_size(),
    cs = scroll.content_size();
  return !vp.height || !cs.height || off.y + vp.height >= cs.height - 32;
}
interface FollowState {
  stickToBottom: boolean;
  pendingScrollBottom: boolean;
  scrollLockUntil: number;
  restorePosition: unknown;
  scrollSettleGen: number;
  isNearBottom(): boolean;
}
export function scrollWheel(state: FollowState, dy: number): boolean {
  const wasFollowing = state.stickToBottom;
  if (dy) {
    state.restorePosition = null;
    state.scrollSettleGen++;
  }
  if (dy > 0) {
    // Scrolling up detaches auto-follow so older messages stay readable.
    state.stickToBottom = false;
    state.pendingScrollBottom = false;
    state.scrollLockUntil = 0;
  } else if (dy < 0 && state.isNearBottom()) state.stickToBottom = true;
  return wasFollowing !== state.stickToBottom;
}
