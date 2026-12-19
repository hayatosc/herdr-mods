import { test } from "node:test";
import assert from "node:assert/strict";
import { followOutput, nearBottom, scrollWheel } from "../mods/agent-chat/chat/scroll.ts";

await test("the live terminal preview follows its last line until scrolled back, independently per turn", () => {
  let y = 0;
  const jumps: number[] = [];
  const scroll = {
    offset: () => ({ y }),
    viewport_size: () => ({ height: 200 }),
    content_size: () => ({ height: 360 }),
    scroll_to_item: (index: number) => jumps.push(index),
  };
  const first = followOutput(scroll, null, "one", "line 1");
  assert.deepEqual(jumps, [1]);
  y = 143;
  assert.equal(followOutput(scroll, first, "one", "line 2"), first);
  assert.deepEqual(jumps, [1]);
  y = 159.5;
  assert.equal(followOutput(scroll, first, "one", "line 3").text, "line 3");
  y = 0;
  assert.equal(followOutput(scroll, first, "two", "other turn").text, "other turn");
  assert.deepEqual(jumps, [1, 1, 1]);
});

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
