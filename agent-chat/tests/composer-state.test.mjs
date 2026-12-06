import test from "node:test";
import assert from "node:assert/strict";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.js";
import { QueueDelivery } from "../mods/agent-chat/chat/queue-delivery.js";
import { sendVerifiedAction } from "../mods/agent-chat/screen/terminal-action.js";

function storage() {
  const entries = new Map();
  return {
    getItem: key => entries.get(key),
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  };
}

test("drafts survive reload with a UTF-16 selection and machine-qualified address", () => {
  const disk = storage();
  const a = new ComposerState(disk);
  a.saveDraft("t1", "local", { start: 0, end: 5 });
  a.saveDraft("lab/t1", "🌱 草稿", { start: 2, end: 5 });
  const b = new ComposerState(disk);
  assert.deepEqual(b.draft("lab/t1"), { value: "🌱 草稿", range: { start: 2, end: 5 } });
  b.saveDraft("t1", "", null);
  assert.equal(a.draft("t1"), null);
  assert.equal(a.draft("lab/t1").value, "🌱 草稿");
  disk.setItem("composer.v1.draft.t9", "{");
  assert.equal(b.draft("t9"), null);
});

function harness() {
  const address = "lab/t1";
  const active = { address, status: "working", app: "codex", turn: 1 };
  const view = {
    currentAddress: address,
    entries: new Map([[address, { sessionId: "thread" }]]),
    entryOf(addr) { return this.entries.get(addr) ?? null; },
    sendingTo: new Set(), sendErrors: new Map(),
    isConversationTarget: target => target?.app === "codex",
    resolveActiveTarget: () => ({ active }),
    isChatShown: () => true, waitingForChoice: () => false,
    actionSnapshot: target => ({ address, app: target.app, turn: target.turn, pid: 42 }),
    promptReceipt() {}, recordSentPrompt() {},
  };
  const tasks = [];
  const cx = { notify() {}, spawn: fn => tasks.push(fn(cx)) };
  const calls = [];
  const state = new ComposerState(storage());
  const report = { foreground: { pid: 42, name: "codex" }, status: { app: "codex", state: "idle" } };
  const h = { active, address, view, calls, tasks, cx, state, report };
  h.core = async args => {
    calls.push(args);
    return args[0] === "get" ? { code: 0, stdout: JSON.stringify(report) } : { code: 0 };
  };
  view.verifiedAction = (request, action, _cx, stillCurrent) => sendVerifiedAction(request, action, {
    hc: args => h.core(args), identify: s => s, selected: () => view.currentAddress === address && stillCurrent(),
  });
  h.queue = new QueueDelivery(view, state);
  h.poll = () => {
    h.queue.observe(active);
    h.queue.advance(active, cx, false, view.entryOf(address)?.sessionId);
  };
  return h;
}

test("multiple ticks drain FIFO once per observed turn and preserve a separate draft", async () => {
  const h = harness();
  h.state.saveDraft(h.address, "still writing", null);
  h.queue.add(h.active, "first");
  h.queue.add(h.active, "second");
  h.active.status = "done";
  h.poll();
  h.poll();
  await Promise.all(h.tasks);
  h.active.status = "idle";
  h.poll();
  assert.deepEqual(h.calls.filter(x => x[0] === "send"), [["send", "--if", "idle", "--", h.address, "first"]]);
  h.active.status = "working";
  h.poll();
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.deepEqual(h.calls.at(-1), ["send", "--if", "idle", "--", h.address, "second"]);
  assert.deepEqual(h.state.queue(h.address), []);
  assert.equal(h.state.draft(h.address).value, "still writing");
});

test("replacement process, shell, picker, and change of pane never receive automatic follow-ups", async () => {
  for (const situation of ["process", "shell", "picker", "pane", "report working", "report blocked"]) {
    const h = harness();
    h.queue.add(h.active, situation);
    h.active.status = "idle";
    if (situation === "process") h.report.foreground.pid = 99;
    if (situation === "shell") h.report.status = null;
    if (situation === "picker") h.view.waitingForChoice = () => true;
    if (situation === "report working") h.report.status.state = "working";
    if (situation === "report blocked") h.report.status.state = "blocked";
    h.poll();
    if (situation === "pane") h.view.currentAddress = "lab/t2";
    await Promise.all(h.tasks);
    assert.equal(h.calls.some(args => args[0] === "send"), false, situation);
    assert.equal(h.state.queue(h.address)[0].text, situation);
  }
});

test("restored and failed deliveries pause and retain the editable message", async () => {
  const h = harness();
  h.queue.add(h.active, "review this");
  const core = h.core;
  h.core = args => args[0] === "send" ? { code: 1, stderr: "offline" } : core(args);
  const resumed = new QueueDelivery(h.view, h.state);
  h.active.status = "idle";
  resumed.advance(h.active, h.cx);
  assert.equal(h.tasks.length, 0);
  resumed.advance(h.active, h.cx, true);
  await Promise.all(h.tasks);
  assert.equal(resumed.watch, null);
  assert.equal(h.state.queue(h.address)[0].text, "review this");
  assert.equal(h.state.queue(h.address)[0].deliveryUnconfirmed, true);
  assert.match(h.view.sendErrors.get(h.address), /check the conversation before sending again/i);
});

test("a dropped send acknowledgement pauses the queue across reloads and retains the independent draft", async () => {
  const h = harness(), writes = [];
  h.state.saveDraft(h.address, "still editing", { start: 2, end: 5 });
  for (const text of ["possibly delivered", "later"]) h.queue.add(h.active, text);
  const read = h.core;
  h.core = async args => {
    if (args[0] !== "send") return read(args);
    writes.push(args.at(-1));
    throw new Error("connection reset while reading the acknowledgement");
  };
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  h.active.turn++;
  h.poll();
  const restored = new QueueDelivery(h.view, new ComposerState(h.state.storage));
  restored.arm(h.active);
  restored.advance(h.active, h.cx);
  assert.equal(restored.watch, null);
  assert.deepEqual(writes, ["possibly delivered"]);
  assert.deepEqual(h.state.queue(h.address).map(row => [row.text, !!row.deliveryUnconfirmed]),
    [["possibly delivered", true], ["later", false]]);
  assert.deepEqual(h.state.draft(h.address), { value: "still editing", range: { start: 2, end: 5 } });
});

test("failed preflight reads and explicit Herdr refusals keep a first send available", async () => {
  for (const failure of ["read", "send"]) {
    const h = harness(), read = h.core;
    h.core = async args => {
      if (args[0] !== failure) return read(args);
      h.calls.push(args);
      return { code: 10, stderr: failure === "read" ? "read failed" :
        JSON.stringify({ error: { kind: "status_mismatch", message: "terminal is busy", hint: "nothing was typed" } }) };
    };
    h.queue.add(h.active, "try once ready");
    h.active.status = "idle";
    h.poll();
    await Promise.all(h.tasks);
    assert.equal(h.calls.filter(args => args[0] === "send").length, failure === "read" ? 0 : 1);
    assert.equal(h.state.queue(h.address)[0].deliveryUnconfirmed, undefined);
    assert.match(h.view.sendErrors.get(h.address), failure === "read" ? /read failed/ : /nothing was typed/);
    assert.equal(h.queue.watch, null);
  }
});

test("closing before dispatch leaves a first send available, while closing after dispatch requires a deliberate resend", async () => {
  for (const phase of ["read", "send"]) {
    const h = harness();
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const core = h.core;
    h.core = async args => {
      const result = await core(args);
      if (args[0] === phase) { entered.resolve(); await release.promise; }
      return result;
    };
    h.queue.add(h.active, "keep the exact item");
    h.queue.add(h.active, "after it");
    h.active.status = "idle";
    h.poll();
    await entered.promise;
    h.queue.close();
    const reopened = harness();
    const store = new ComposerState(h.state.storage);
    reopened.queue = new QueueDelivery(reopened.view, store);
    const head = store.queue(h.address)[0];
    assert.equal(!!head.deliveryUnconfirmed, phase === "send");
    assert.equal(reopened.queue.isDelivering(head.id), false);
    reopened.active.status = "idle";
    if (phase === "send") {
      reopened.queue.arm(reopened.active);
      reopened.queue.watch.sawWorking = true;
      reopened.poll();
      assert.equal(reopened.tasks.length, 0);
    }
    const resumed = Promise.withResolvers(), acknowledged = Promise.withResolvers();
    const newCore = reopened.core;
    reopened.core = async args => {
      if (args[0] === "send") { resumed.resolve(); await acknowledged.promise; }
      return newCore(args);
    };
    reopened.queue.advance(reopened.active, reopened.cx, true, "thread");
    await resumed.promise;
    release.resolve();
    await Promise.all(h.tasks);
    assert.equal(reopened.queue.isDelivering(head.id), true, "a late response from the closed view released the new view's lock");
    assert.deepEqual(store.queue(h.address).map(row => row.text), ["keep the exact item", "after it"]);
    assert.equal(h.calls.filter(args => args[0] === "send").length, phase === "send" ? 1 : 0);
    acknowledged.resolve();
    await Promise.all(reopened.tasks);
    assert.deepEqual(store.queue(h.address).map(row => row.text), ["after it"]);
  }
});

test("a definite refusal to resend does not erase the first write's unknown outcome", async () => {
  const h = harness(), core = h.core;
  const head = { id: "unconfirmed", text: "original follow-up", deliveryUnconfirmed: true };
  h.state.saveQueue(h.address, [head]);
  h.active.status = "idle";
  h.core = args => args[0] === "send" ? { code: 1, stderr: '{"error":{"kind":"status_mismatch","message":"nothing typed"}}' } : core(args);
  h.queue.advance(h.active, h.cx, true, "thread");
  await Promise.all(h.tasks);
  assert.deepEqual(h.state.queue(h.address), [head]);
});

test("a persistent queue whose delivery marker cannot be saved stops before writing and can retry", async () => {
  const h = harness(), disk = h.state.storage;
  h.queue.add(h.active, "one copy only");
  const initial = h.state.queue(h.address);
  const set = disk.setItem;
  disk.setItem = () => { throw new Error("storage quota exceeded"); };
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.equal(h.calls.filter(args => args[0] === "send").length, 0);
  assert.deepEqual(h.state.queue(h.address), initial);
  assert.deepEqual(new ComposerState(disk).queue(h.address), initial);
  assert.equal(h.queue.watch, null);
  assert.match(h.view.sendErrors.get(h.address), /could not save/i);
  disk.setItem = set;
  h.queue.advance(h.active, h.cx, true, "thread");
  await Promise.all(h.tasks);
  assert.equal(h.calls.filter(args => args[0] === "send").length, 1);
  assert.deepEqual(new ComposerState(disk).queue(h.address), []);
});

test("an intentionally memory-only queue still supports delivery", async () => {
  const h = harness();
  h.queue = new QueueDelivery(h.view, new ComposerState(null));
  h.queue.add(h.active, "temporary queue");
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.equal(h.calls.filter(args => args[0] === "send").length, 1);
  assert.deepEqual(h.queue.store.queue(h.address), []);
});

test("queued follow-ups preserve the exact multiline body through delivery", async () => {
  const h = harness();
  const text = "  First line\n\n  indented line 🌱\n";
  h.queue.add(h.active, text);
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.deepEqual(h.calls.at(-1), ["send", "--if", "idle", "--", h.address, text]);
});

test("a restored or reclassified native command cannot be delivered by resuming the follow-up queue", async () => {
  const h = harness();
  let catalog = { items: [], loading: true };
  h.view.getCommandCatalog = () => catalog;
  h.active.status = "idle";
  const head = { id: "before-discovery", text: "/extensions list" };
  h.state.saveQueue(h.address, [head]);
  const restored = new QueueDelivery(h.view, new ComposerState(h.state.storage));
  restored.arm(h.active);
  restored.watch.sawWorking = true;
  restored.advance(h.active, h.cx, false, "thread");
  catalog = { items: [{ dispatch: "/extensions", category: "extension", mode: "interactive" }], loading: false };
  restored.advance(h.active, h.cx, false, "thread");
  restored.advance(h.active, h.cx, true, "thread");
  assert.equal(restored.watch, null);
  assert.equal(h.tasks.length, 0);
  assert.deepEqual(h.state.queue(h.address), [head]);
  let count = 0;
  h.view.isActionTarget = () => true;
  h.view.dispatchSlashCommand = (item, text, target, snapshot, _cx, control, origin) => {
    assert.equal(item.dispatch, "/extensions");
    assert.equal(text, head.text);
    assert.equal(target.address, h.address);
    assert.equal(snapshot.pid, 42);
    assert.equal(control, true);
    assert.equal(origin.current(), true);
    origin.beforeWrite();
    assert.equal(h.state.queue(h.address)[0].deliveryUnconfirmed, true);
    assert.equal(origin.current(), true, "marking a reviewed command must preserve its own result tracking");
    count++;
    origin.finish(count === 2, { deliveryUnconfirmed: true });
  };
  h.state.saveDraft(h.address, "private draft", null);
  restored.runReviewedCommand(h.active, head, h.view.actionSnapshot(h.active), h.cx);
  assert.equal(h.state.queue(h.address)[0].deliveryUnconfirmed, true);
  restored.advance(h.active, h.cx, true, "thread");
  assert.equal(count, 1);
  restored.runReviewedCommand(h.active, h.state.queue(h.address)[0], h.view.actionSnapshot(h.active), h.cx);
  assert.deepEqual(h.state.queue(h.address), []);
  assert.equal(h.state.draft(h.address).value, "private draft");
});

test("command discovery can reclassify the queue head during live preflight", async () => {
  const h = harness(), item = { dispatch: "/extension", category: "extension" };
  let commands = [];
  h.view.getCommandCatalog = () => ({ items: commands });
  const previous = h.core;
  h.core = args => {
    if (args[0] === "read") commands = [item];
    return previous(args);
  };
  h.queue.add(h.active, "/extension live");
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.equal(h.calls.some(args => args[0] === "send"), false);
  assert.equal(h.state.queue(h.address)[0].text, "/extension live");
});

test("a completed turn between two idle polls unlocks exactly the next follow-up", async () => {
  const h = harness();
  for (const text of ["first", "second", "third"]) h.queue.add(h.active, text);
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  h.active.turn++;
  h.poll();
  await Promise.all(h.tasks);
  h.poll();
  assert.deepEqual(h.state.queue(h.address).map(i => i.text), ["third"]);
  assert.equal(h.calls.filter(args => args[0] === "send").length, 2);
});

test("a queued message waits for a known session to be reidentified and pauses on a different session", async () => {
  const h = harness();
  h.queue.add(h.active, "follow-up for thread A");
  h.active.status = "idle";
  h.queue.advance(h.active, h.cx, false, null);
  assert.equal(h.calls.length, 0);
  h.queue.advance(h.active, h.cx, false, "thread B");
  await Promise.all(h.tasks);
  assert.equal(h.calls.length, 0);
  assert.equal(h.queue.watch, null);
  assert.match(h.view.sendErrors.get(h.address), /conversation changed/);
});

test("a late history read from another pane cannot disarm the current queue", async () => {
  const h = harness();
  h.queue.add(h.active, "send here");
  h.queue.advance({ ...h.active, address: "old/t3", status: "idle" }, h.cx, false, "old");
  assert.equal(h.queue.watch.address, h.address);
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.deepEqual(h.state.queue(h.address), []);
});

test("pausing while the live screen is being checked leaves the follow-up queued", async () => {
  const h = harness();
  const core = h.core;
  h.core = args => {
    if (args[0] === "read") h.queue.pause();
    return core(args);
  };
  h.queue.add(h.active, "still queued");
  h.active.status = "idle";
  h.poll();
  await Promise.all(h.tasks);
  assert.equal(h.calls.some(args => args[0] === "send"), false);
  assert.equal(h.state.queue(h.address)[0].text, "still queued");
});

test("moving a queued follow-up to the front preserves the rest and respects an in-flight head", async () => {
  const h = harness();
  for (const text of ["first", "second", "third"]) h.queue.add(h.active, text);
  const third = h.state.queue(h.address)[2];
  h.queue.moveToFront(h.address, third.id);
  assert.deepEqual(h.state.queue(h.address).map(i => i.text), ["third", "first", "second"]);
  h.active.status = "idle";
  h.poll();
  h.queue.moveToFront(h.address, h.state.queue(h.address)[2].id);
  await Promise.all(h.tasks);
  assert.deepEqual(h.state.queue(h.address).map(i => i.text), ["first", "second"]);
  assert.equal(h.calls.at(-1).at(-1), "third");
});

test("a failed provider turn holds its follow-ups until a single explicit recovery send", async () => {
  const h = harness();
  for (const text of ["retry the build", "report results"]) h.queue.add(h.active, text);
  h.report.status.state = h.active.status = "error";
  h.poll();
  assert.equal(h.queue.watch, null);
  assert.deepEqual(h.calls, []);
  h.queue.advance(h.active, h.cx, true);
  await Promise.all(h.tasks);
  assert.deepEqual(h.calls.filter(args => args[0] === "send"), [["send", "--", h.address, "retry the build"]]);
  assert.deepEqual(h.state.queue(h.address).map(item => item.text), ["report results"]);
  assert.equal(h.queue.watch, null);
  h.report.status.state = h.active.status = "idle";
  h.active.turn++;
  h.poll();
  assert.equal(h.calls.filter(args => args[0] === "send").length, 1);
});

test("manual queue recovery on error retains the item if a new prompt, process, or session took over", async () => {
  for (const changed of ["working", "permission", "new process", "new session", "no report"]) {
    const h = harness();
    h.queue.add(h.active, "send only to the reviewed conversation");
    h.report.status.state = h.active.status = "error";
    h.poll();
    if (changed === "working") h.report.status.state = "working";
    if (changed === "permission") h.report.status = { state: "blocked", kind: "permission", app: "codex" };
    if (changed === "new process") h.report.foreground.pid++;
    if (changed === "no report") h.report.status = null;
    if (changed === "new session") h.view.entries.get(h.address).sessionId = "different";
    h.queue.advance(h.active, h.cx, true, "thread");
    await Promise.all(h.tasks);
    assert.equal(h.calls.filter(args => args[0] === "send").length, 0, changed);
    assert.equal(h.state.queue(h.address).length, 1);
  }
});
