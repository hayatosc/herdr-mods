import { test } from "node:test";
import assert from "node:assert/strict";
import { nearBottom, scrollWheel } from "../mods/agent-chat/chat/scroll.ts";
await test("manual scrolling cancels pending jumps and follows again within 32px", () => {
  let y = 67;
  const scroll = { offset: () => ({ y }), viewport_size: () => ({ height: 100 }), content_size: () => ({ height: 200 }) };
  const state = {
    stickToBottom: true,
    scrollSettleGen: 0,
    pendingScrollBottom: true,
    scrollLockUntil: 100,
    restorePosition: {},
    isNearBottom: () => nearBottom(scroll),
  };
  assert.ok(scrollWheel(state, 1));
  assert.equal(state.pendingScrollBottom, false);
  assert.equal(state.restorePosition, null);
  assert.equal(state.scrollLockUntil, 0);
  assert.equal(scrollWheel(state, -1), false);
  y++;
  assert.ok(scrollWheel(state, -1));
  assert.equal(state.scrollSettleGen, 3);
});
