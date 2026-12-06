"""Regression tests for the extractor that runs on the terminal's machine."""
import json
import os
import re
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4

SOURCE = (Path(__file__).resolve().parents[1] / "mods/agent-chat/session.js").read_text(encoding="utf8")
EXTRACTOR = SOURCE.split("const SESSION_EXTRACTOR_PY = String.raw`", 1)[1].split("\n`;", 1)[0]


class SessionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.helper = self.home / "extract.py"
        self.helper.write_text(EXTRACTOR, encoding="utf-8")

    def extract(self, agent, env=None, **options):
        req = {"agent": agent, "cwd": "/repo", "pid": None, **options}
        result = subprocess.run(
            [sys.executable, str(self.helper), json.dumps(req)],
            env={**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home), "PYTHONUTF8": "1", **(env or {})},
            capture_output=True, encoding="utf-8", check=True,
        )
        return json.loads(result.stdout)

    def target_process(self, *fds, **env):
        process = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.buffer.read()"],
                                   stdin=subprocess.PIPE, pass_fds=fds,
                                   env={**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home), **env})
        self.addCleanup(process.wait)
        self.addCleanup(process.stdin.close)
        return process.pid

    def rollout(self, uid, text):
        path = self.home / ".codex/sessions/2026/12/06" / f"rollout-test-{uid}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        records = [
            {"type": "session_meta", "payload": {"id": uid, "cwd": "/repo", "source": "cli"}},
            {"type": "response_item", "payload": {"type": "message", "role": "user",
             "content": [{"type": "input_text", "text": text}]}},
        ]
        path.write_text("".join(json.dumps(r) + "\n" for r in records))
        return path

    @unittest.skipUnless(Path("/proc/self/fd").is_dir(), "Linux writer-lock ownership")
    def test_empty_and_populated_codex_never_read_sibling(self):
        uid = str(uuid4())
        locks = self.home / ".codex/thread-writer-locks"
        locks.mkdir(parents=True)
        with (locks / f"{uid}.lock").open("w") as lock:
            pid = self.target_process(lock.fileno())
            self.rollout(str(uuid4()), "Another tab")
            self.assertTrue(self.extract("codex", pid=pid)["noSession"])
            path = self.rollout(uid, "This tab")
            self.rollout(str(uuid4()), "Newer sibling")
            result = self.extract("codex", pid=pid)
            self.assertEqual(result["sessionId"], path.name)
            self.assertEqual([m["text"] for m in result["messages"]], ["This tab"])

    def test_claude_uses_pid_and_reports_requested_edits(self):
        uid = str(uuid4())
        sessions = self.home / ".claude/sessions"
        sessions.mkdir(parents=True)
        pid = self.target_process()
        (sessions / f"{pid}.json").write_text(json.dumps({"sessionId": uid, "pid": pid}))
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        records = [
            {"type": "user", "message": {"content": "Change the status"}},
            {"type": "assistant", "message": {"model": "example", "content": [
                {"type": "tool_use", "name": "Edit", "input": {
                    "file_path": "status.md", "old_string": "Status: pending", "new_string": "Status: ready"}},
                {"type": "text", "text": "Updated."}]}},
        ]
        (folder / f"{uid}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        (folder / "newer.jsonl").write_text("{}\n")
        result = self.extract("claude", pid=pid, maxTurns=1)
        self.assertEqual(result["sessionId"], uid)
        self.assertTrue(result["hasEarlier"])
        patch = result["messages"][0]["blocks"][0]["items"][0]["patch"]
        self.assertEqual((patch["file"], patch["added"], patch["removed"]), ("status.md", 1, 1))
        self.assertEqual(patch["lines"][-2:], ["-Status: pending", "+Status: ready"])

    def copilot_log(self, sid, events, cwd="/repo", profile=None):
        root = (profile or self.home / ".copilot") / "session-state" / sid
        root.mkdir(parents=True, exist_ok=True)
        rows = [("session.start", {"sessionId": sid, "context": {"cwd": cwd}, "selectedModel": "initial"})] + events
        with (root / "events.jsonl").open("w", encoding="utf8") as f:
            for i, (kind, data, *extra) in enumerate(rows):
                f.write(json.dumps({"id": str(i), "type": kind, "data": data, **(extra[0] if extra else {})}) + "\n")
        return root

    def test_copilot_pid_lock_wins_and_missing_live_history_does_not_show_a_sibling(self):
        pid = self.target_process(COPILOT_HOME=str(self.home / "private-profile"))
        a, b, c = [str(uuid4()) for _ in range(3)]
        profile = self.home / "private-profile"
        first = self.copilot_log(a, [("user.message", {"content": "Started here in a different terminal"})], profile=profile)
        second = self.copilot_log(b, [("user.message", {"content": "This terminal owns this exact session"})], cwd="/elsewhere", profile=profile)
        opts = {"pid": pid, "launchSessionId": a, "fingerprint": ["Started here in a different terminal"]}
        lock = second / f"inuse.{pid}.lock"
        lock.write_text(str(pid))
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], b)
        second.joinpath("events.jsonl").unlink()
        self.assertTrue(self.extract("copilot", **opts)["noSession"])
        lock.unlink()
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], a)
        self.assertTrue(self.extract("copilot", pid=pid)["noSession"])
        self.assertTrue(self.extract("copilot", **opts, copilotRemote=True)["noSession"])
        other = self.copilot_log(c, [("user.message", {"content": "Started here in a different terminal"})], profile=profile)
        self.assertTrue(self.extract("copilot", **opts)["noSession"])
        self.assertEqual(self.extract("copilot", pid=pid, launchSessionId=a)["sessionId"], a)
        self.assertTrue(self.extract("copilot", pid=pid, launchSessionId=a, lastResolvedSession=c)["noSession"])
        self.assertTrue(self.extract("copilot", pid=pid, launchSessionId=a, resetAt=1, clearedSessions=[a])["noSession"])
        (first / f"inuse.{pid}.lock").write_text("different")
        self.assertTrue(self.extract("copilot", pid=pid)["noSession"])
        (other / f"inuse.{pid}.lock").write_text(str(pid))
        os.utime(other / f"inuse.{pid}.lock", (1, 1))
        self.assertTrue(self.extract("copilot", pid=pid, createdMs=60000)["noSession"])

    def test_copilot_submitted_root_tasks_keep_each_turn_and_identify_their_own_history(self):
        sid = str(uuid4())
        prompts = ["First actual user submission in this test workspace", "Another direct submission with a distinct task ID"]
        events = []
        for n, prompt in enumerate(prompts):
            data = {"content": prompt, "hasSubmittedTask": True, "delivery": "idle", "messageId": str(uuid4()),
                    "interactionId": str(uuid4()), "turnId": str(n), "parentAgentTaskId": str(uuid4())}
            events += [("user.message", data), ("user.message", {**data, "content": "Nested task"}, {"agentId": "child"}),
                       ("assistant.message", {"content": f"Answer {n}"})]
        self.copilot_log(sid, events)
        self.copilot_log(str(uuid4()), [("user.message", {"content": "Other project tab"})])
        report = self.extract("copilot", fingerprint=[prompts[0]])
        self.assertEqual(report["sessionId"], sid)
        self.assertEqual([t["role"] for t in report["messages"]], ["user", "assistant", "user", "assistant"])
        self.assertEqual([t["text"] for t in report["messages"] if t["role"] == "user"], prompts)

    def test_copilot_persisted_root_events_tool_results_and_pagination(self):
        sid = str(uuid4())
        raw = "  Read this image and change the formula\n"
        private = "PRIVATE-ATTACHMENT-OR-INJECTED-PAYLOAD"
        args = {"path": "sum.c", "old_str": "a - b", "new_str": "a + b"}
        root = self.copilot_log(sid, [
            ("user.message", {"content": raw, "attachments": [{"type": "blob", "data": private}], "transformedContent": private}),
            ("user.message", {"content": private, "source": "skill-review"}),
            ("user.message", {"content": private, "parentAgentTaskId": "child"}),
            ("assistant.message", {"content": private, "model": "child"}, {"agentId": "child"}),
            ("assistant.message", {"content": private, "parentToolCallId": "task"}),
            ("assistant.message_delta", {"deltaContent": "uncommitted text"}),
            ("session.model_change", {"newModel": "active-model"}),
            ("assistant.message", {"content": "Checking.", "model": "active-model", "reasoningOpaque": private,
                                  "toolRequests": [{"toolCallId": "edit-id", "name": "edit", "arguments": args}]}),
            ("tool.execution_start", {"toolCallId": "edit-id", "toolName": "edit", "arguments": args}),
            ("tool.execution_complete", {"toolCallId": "edit-id", "success": False, "error": {"message": "No match"}}),
            ("tool.execution_start", {"toolCallId": "read-id", "toolName": "view", "arguments": {"path": "sum.c"}}),
            ("tool.execution_complete", {"toolCallId": "read-id", "success": True,
                                         "result": {"contents": [{"type": "image", "data": private}, {"type": "text", "text": "new source"}]}}),
            ("session.error", {"message": "Temporarily unavailable"}),
            ("abort", {"reason": "stopped"}),
            ("session.compaction_complete", {"success": True, "summaryContent": "Kept the formula"}),
            ("assistant.message", {"content": "Done."}),
            ("session.usage_info", {"currentTokens": 1200, "tokenLimit": 64000}),
        ], profile=self.home / "profile")
        with (root / "events.jsonl").open("a") as f:
            f.write('{"unfinished":')
        opts = {"launchSessionId": sid, "copilotConfigDir": "profile", "copilotLaunchCwd": str(self.home)}
        full = self.extract("copilot", **opts)
        self.assertEqual((full["model"], full["context"]), ("active-model", "1,200 / 64,000 tokens"))
        self.assertEqual([(m["role"], m["id"]) for m in full["messages"]], [("user", "1"), ("assistant", "8")])
        self.assertEqual(full["messages"][0]["text"], raw)
        self.assertEqual(full["messages"][0]["attachments"], 1)
        self.assertNotIn(private, json.dumps(full))
        self.assertNotIn("uncommitted", json.dumps(full))
        blocks = full["messages"][1]["blocks"]
        self.assertEqual((blocks[0]["text"], blocks[-1]["text"]), ("Checking.", "Done."))
        edit, read, error, abort, compact = blocks[1]["items"]
        self.assertEqual((edit["patch"]["file"], edit["result"]), ("sum.c", {"status": "failed", "text": "No match"}))
        self.assertEqual((read["category"], read["result"]), ("read", {"status": "returned", "text": "new source"}))
        self.assertEqual((error["result"]["status"], abort["title"], compact["title"]), ("failed", "Turn interrupted", "Context compacted"))
        page = self.extract("copilot", **opts, maxTurns=1, prevRev=full["rev"])
        self.assertTrue(page["hasEarlier"])
        self.assertEqual((page["firstUser"]["text"], page["firstUser"]["attachments"]), (raw, 1))
        self.assertTrue(self.extract("copilot", **opts, maxTurns=1, prevRev=page["rev"])["unchanged"])

    def test_clipped_utf16_does_not_hide_an_entire_saved_conversation(self):
        sid = str(uuid4())
        self.rollout(sid, "日本語📝\ud83d - \udcfe / literal \\ud83d")
        result = self.extract("codex", launchSessionId=sid)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["messages"][0]["text"], "日本語📝� - � / literal \\ud83d")

    def test_archive_pages_follow_provider_message_ids_and_revisions(self):
        texts = [f"Archive match {i}" for i in range(20)] + ["Newest visible request"]
        sid = str(uuid4())
        def write(path, rows):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf8")
        codex = self.rollout(sid, "placeholder")
        write(codex, [json.loads(codex.read_text().splitlines()[0])] + [
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": t}]}}
            for t in texts])
        write(self.home / ".claude/projects/-repo" / (sid + ".jsonl"),
              [{"type": "user", "message": {"content": t}} for t in texts])
        write(self.home / ".gemini/antigravity-cli/brain" / sid / ".system_generated/logs/transcript.jsonl",
              [{"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": t} for t in texts])
        self.pi_file("archive.jsonl", [{"type": "message", "id": str(i), "parentId": str(i - 1) if i else None,
                                       "message": {"role": "user", "content": t}} for i, t in enumerate(texts)])
        self.copilot_log(sid, [("user.message", {"content": t}) for t in texts])
        self.grok_session(sid, [("user_message_chunk", {"_meta": {"promptIndex": i}, "content": {"type": "text", "text": t}})
                                for i, t in enumerate(texts)])
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        for v2 in (False, True):
            with closing(sqlite3.connect(folder / ("v2.db" if v2 else "v1.db"))) as db:
                if v2:
                    db.executescript("""CREATE TABLE session_v2 (id, title, directory, time_updated);
                        CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                        INSERT INTO session_v2 VALUES ('s','Chat','/repo',1);""")
                    db.executemany("INSERT INTO session_message VALUES (?,'s','user',?,?,?)",
                                   [(str(i), i, i, json.dumps({"text": t})) for i, t in enumerate(texts)])
                else:
                    db.executescript("""CREATE TABLE session (id, title, directory, time_updated);
                        CREATE TABLE message (id, session_id, time_created, data);
                        CREATE TABLE part (id, message_id, time_created, data);
                        INSERT INTO session VALUES ('s','Chat','/repo',1);""")
                    for i, t in enumerate(texts):
                        db.execute("INSERT INTO message VALUES (?,'s',?,?)", (str(i), i, '{"role":"user"}'))
                        db.execute("INSERT INTO part VALUES (?,?,?,?)", (str(i), str(i), i, json.dumps({"type": "text", "text": t})))
                db.commit()
        for agent, options in [("claude", {}), ("codex", {}), ("antigravity", {"conversationHint": sid[:9]}), ("pi", {}),
                               ("copilot", {"launchSessionId": sid}), ("grok", {"launchSessionId": sid}),
                               ("opencode", {"env": {"OPENCODE_DB": "v1.db"}}),
                               ("opencode", {"env": {"OPENCODE_DB": "v2.db"}})]:
            with self.subTest(agent=agent, options=options):
                latest = self.extract(agent, maxTurns=1, **options)
                self.assertTrue(latest["hasEarlier"])
                anchor = latest["messages"][0]["id"]
                self.assertEqual(latest["messages"][0]["text"], texts[-1])
                def search(before, query="ARCHIVE MATCH", **opts):
                    return self.extract(agent, maxTurns=1, prevRev=latest["rev"],
                                        searchHistory={"query": query, "before": before}, **options, **opts)
                first = search(anchor)
                self.assertEqual((first["rev"], first["sessionId"]), (latest["rev"], latest["sessionId"]))
                self.assertEqual([row["text"] for row in first["messages"]], texts[8:20])
                self.assertTrue(first["hasEarlierMatches"])
                second = search(first["messages"][0]["id"])
                self.assertEqual([row["text"] for row in second["messages"]], texts[:8])
                self.assertFalse(second["hasEarlierMatches"])
                self.assertTrue(search("no-such-message")["searchChanged"])
                self.assertEqual(search(anchor, "unrelated phrase")["messages"], [])
                if agent == "pi":
                    redraw = self.extract(agent, maxTurns=1, prevRev=latest["rev"], piScreen=["newterminalfooterunrelatedtolog"])
                    self.assertTrue(redraw["unchanged"])
                    self.assertNotEqual(redraw["rev"], latest["rev"])
                    self.assertEqual(search(anchor, piScreen=["newterminalfooterunrelatedtolog"])["rev"], redraw["rev"])

    def grok_session(self, sid, updates, group="%2Frepo", parent=None):
        folder = self.home / ".grok/sessions" / group / sid
        folder.mkdir(parents=True)
        (folder / "summary.json").write_text(json.dumps({"info": {"id": sid, "cwd": "/repo"}, "generated_title": "Review",
            "parent_session_id": parent, "current_model_id": "grok-test"}))
        with (folder / "updates.jsonl").open("w") as stream:
            for kind, data, *extra in updates:
                params = {"sessionId": (extra[0] if extra else sid), "update": {"sessionUpdate": kind, **data}}
                if extra and len(extra) > 1 and extra[1] == "legacy":
                    row = params
                else:
                    method = "_x.ai/session/update" if kind in ("rewind_marker", "turn_completed") else "session/update"
                    row = {"method": method, "params": params, "timestamp": "2026-01-02T00:00:00Z"}
                stream.write(json.dumps(row) + "\n")
        return folder

    @unittest.skipUnless(Path("/proc/self/fd").is_dir(), "Linux process writer ownership")
    def test_grok_registry_writer_and_shared_cwd_never_select_a_newer_sibling(self):
        a, b = str(uuid4()), str(uuid4())
        row = [("user_message_chunk", {"content": {"type": "text", "text": "Common question in both tabs"}})]
        first = self.grok_session(a, row, group="long-path-hash")
        self.grok_session(b, row)
        (first.parent / ".cwd").write_text("/repo")
        self.assertTrue(self.extract("grok", fingerprint=["Common question in both tabs"])["noSession"])
        self.assertEqual(self.extract("grok", launchSessionId=b)["sessionId"], b)
        self.assertTrue(self.extract("grok", launchSessionId=a, lastResolvedSession=b)["noSession"])
        log = first / "events.jsonl"
        with log.open("w") as writer:
            pid = self.target_process(writer.fileno())
            self.assertEqual(self.extract("grok", pid=pid, launchSessionId=b)["sessionId"], a)
            self.assertTrue(self.extract("grok", pid=pid, resetAt=1, clearedSessions=[a])["noSession"])
            first.joinpath("updates.jsonl").unlink()
            self.assertTrue(self.extract("grok", pid=pid, launchSessionId=b)["noSession"])
        pid = self.target_process()
        ticks = int((Path("/proc") / str(pid) / "stat").read_text().rsplit(")", 1)[1].split()[19])
        registry = self.home / ".grok/active_sessions.json"
        owner = {"session_id": b, "cwd": "/repo", "pid": pid, "pid_start": ticks}
        registry.write_text(json.dumps([owner]))
        self.assertEqual(self.extract("grok", pid=pid)["sessionId"], b)
        registry.write_text(json.dumps([{**owner, "pid_start": ticks - 1}]))
        self.assertTrue(self.extract("grok", pid=pid)["noSession"])
        registry.write_text(json.dumps([owner, {**owner, "session_id": a}]))
        self.assertTrue(self.extract("grok", pid=pid)["noSession"])

    def test_grok_canonical_acp_chunks_rewind_activity_and_handoff(self):
        sid, parent, foreign = [str(uuid4()) for _ in range(3)]
        private = "not-for-the-transcript"
        def text(s):
            return {"type": "text", "text": s}
        folder = self.grok_session(sid, [
            ("user_message_chunk", {"_meta": {"promptIndex": 0}, "content": text("  First ")}, sid, "legacy"),
            ("user_message_chunk", {"_meta": {"promptIndex": 0}, "content": text("question\n")}),
            ("user_message_chunk", {"_meta": {"promptIndex": 0}, "content": {"type": "image", "data": private}}),
            ("agent_message_chunk", {"content": text("One")}),
            ("agent_message_chunk", {"content": text(" answer.")}),
            ("user_message_chunk", {"_meta": {"promptIndex": 1}, "content": text("Discarded")}),
            ("agent_message_chunk", {"content": text("Discarded reply")}),
            ("rewind_marker", {"target_prompt_index": 1}),
            ("user_message_chunk", {"_meta": {"promptIndex": 1}, "content": {**text(private), "_meta": {"displayText": "/review"}}}),
            ("user_message_chunk", {"_meta": {"hostTurn": True}, "content": text(private)}),
            ("agent_thought_chunk", {"content": text("Checking")}),
            ("agent_message_chunk", {"content": text(private)}, foreign),
            ("agent_message_chunk", {"content": text(private)}, parent),
            ("tool_call", {"toolCallId": "x", "title": "Edit source", "rawInput": {"secret": private}}),
            ("tool_call_update", {"toolCallId": "x", "kind": "edit", "status": "in_progress", "content": [
                {"type": "diff", "path": "file.py", "oldText": "before", "newText": "after"}]}),
            ("tool_call_update", {"toolCallId": "x", "status": "failed", "rawOutput": {"content": private}, "content": [
                {"type": "content", "content": {"type": "image", "data": private}}, {"type": "content", "content": text("Denied")}]}),
            ("plan", {"entries": [{"content": "Review", "status": "in_progress", "priority": "high"}]}),
            ("turn_completed", {"stop_reason": "rate_limit"}),
        ], parent=parent)
        (folder / "chat_history.jsonl").write_text(private)
        with (folder / "updates.jsonl").open("a") as f:
            f.write('{"method":')
        data = self.extract("grok", launchSessionId=sid)
        self.assertEqual((data["title"], data["model"]), ("Review", "grok-test"))
        self.assertNotIn(private, json.dumps(data))
        self.assertNotIn("Discarded", json.dumps(data))
        first, response, second, reply = data["messages"]
        self.assertEqual((first["text"], first["attachments"]), ("  First question\n", 1))
        self.assertEqual((response["blocks"][0]["text"], second["text"]), ("One answer.", "/review"))
        think, edit = reply["blocks"][0]["items"]
        self.assertEqual((think["detail"], edit["category"], edit["patch"]["file"]), ("Checking", "edit", "file.py"))
        self.assertEqual(edit["result"], {"text": "Denied", "status": "failed"})
        self.assertEqual(reply["blocks"][1]["steps"], [{"label": "Review", "status": "in_progress"}])
        self.assertEqual(reply["blocks"][2]["items"][0]["detail"], "rate limit")
        page = self.extract("grok", launchSessionId=sid, maxTurns=1)
        self.assertTrue(page["hasEarlier"])
        self.assertEqual(page["firstUser"]["id"], first["id"])
        self.assertEqual(page["firstUser"]["attachments"], 1)
        self.assertTrue(self.extract("grok", launchSessionId=sid, maxTurns=1, prevRev=page["rev"])["unchanged"])

    def test_explicit_launch_uuid_is_only_a_cold_start_fallback(self):
        a, b, missing = [str(uuid4()) for _ in range(3)]
        for agent in ("claude", "codex", "antigravity"):
            with self.subTest(agent=agent):
                for uid, msg in [(a, "Selected at launch"), (b, "Another native conversation")]:
                    if agent == "codex":
                        self.rollout(uid, msg)
                    elif agent == "claude":
                        folder = self.home / ".claude/projects/-repo"
                        folder.mkdir(exist_ok=True, parents=True)
                        (folder / (uid + ".jsonl")).write_text(json.dumps({"type": "user", "message": {"content": msg}}) + "\n")
                    else:
                        folder = self.home / ".gemini/antigravity-cli/brain" / uid / ".system_generated/logs"
                        folder.mkdir(parents=True)
                        (folder / "transcript.jsonl").write_text(json.dumps({"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": msg}) + "\n")
                opts = {"launchSessionId": a, "isResumed": True}
                launch = self.extract(agent, **opts)
                self.assertEqual(launch["messages"][0]["text"], "Selected at launch")
                self.assertTrue(self.extract(agent, launchSessionId=missing, isResumed=True)["noSession"])
                switched = self.extract(agent, fingerprint=["Another native conversation"], **opts)
                self.assertEqual(switched["messages"][0]["text"], "Another native conversation")
                self.assertTrue(self.extract(agent, lastResolvedSession=switched["sessionId"], **opts)["noSession"])
                self.assertTrue(self.extract(agent, resetAt=1, clearedSessions=[launch["sessionId"], switched["sessionId"]], **opts)["noSession"])
                if agent == "antigravity":
                    self.assertEqual(self.extract(agent, conversationHint=b[:9], **opts)["sessionId"], b)
                if agent == "claude":
                    pid = self.target_process()
                    sessions = self.home / ".claude/sessions"
                    sessions.mkdir()
                    (sessions / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": b}))
                    self.assertEqual(self.extract(agent, pid=pid, **opts)["sessionId"], b)

    def test_claude_restored_and_declined_permissions_retain_native_outcomes(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        events = [{"type": "user", "message": {"content": "Run checks"}}]
        for denial in ["interrupted", "user-rejected"]:
            events.append({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": denial, "name": "Bash", "input": {"command": "check"}}]}})
            events.append({"type": "user", "toolDenialKind": denial, "message": {"content": [
                {"type": "tool_result", "tool_use_id": denial, "is_error": True, "content": denial}]}})
        (folder / (str(uuid4()) + ".jsonl")).write_text("\n".join(map(json.dumps, events)))
        turns = self.extract("claude")["messages"]
        self.assertEqual([i["result"]["status"] for b in turns[1]["blocks"] for i in b.get("items", [])],
                         ["interrupted", "rejected"])

    def test_claude_tool_outputs_follow_ids_and_never_emit_media(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        records = [
            {"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": "first", "name": "Read", "input": {"path": "a"}},
                {"type": "tool_use", "id": "second", "name": "Read", "input": {"path": "b"}},
            ]}},
            {"type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": "second", "content": "Missing file", "is_error": True},
                {"type": "tool_result", "tool_use_id": "first", "content": [
                    {"type": "image", "source": {"data": "binary data"}},
                    {"type": "text", "text": "First line\n" + "x" * 3000 + "\nLast line"},
                ]},
            ]}},
        ]
        (folder / "tools.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        messages = self.extract("claude")["messages"]
        self.assertEqual(len(messages), 1)
        first, second = messages[0]["blocks"][0]["items"]
        self.assertEqual(second["result"], {"status": "failed", "text": "Missing file"})
        self.assertEqual(first["result"]["status"], "returned")
        self.assertNotIn("binary data", first["result"]["text"])
        self.assertLessEqual(len(first["result"]["text"]), 1200)
        self.assertTrue(first["result"]["text"].endswith("Last line"))

    def test_claude_replays_a_delivered_mid_turn_prompt_once_at_its_native_position(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / (str(uuid4()) + ".jsonl")
        first, second, text_block, tool_block, answer = [str(uuid4()) for _ in range(5)]

        def user(uid, text):
            return {"type": "user", "uuid": uid, "message": {"content": text}}

        def assistant(uid, block):
            # Claude writes separate transcript entries for blocks of the same API message.
            return {"type": "assistant", "uuid": uid, "message": {"id": "msg_shared", "content": [block]}}

        def queued(kind, prompt, source, mode="prompt"):
            return {"type": "attachment", "uuid": str(uuid4()), "attachment": {
                "type": "queued_command", "origin": {"kind": kind}, "commandMode": mode,
                "humanTurn": True, "source_uuid": source, "prompt": prompt}}

        text = {"type": "text", "text": "Checking it"}
        prefix = [{**user(first, "Hidden sidechain copy"), "isSidechain": True},
                  user(first, "First"), {"type": "queue-operation", "operation": "enqueue", "content": "Steer"},
                  assistant(text_block, text),
                  assistant(tool_block, {"type": "tool_use", "name": "Read", "id": "tool1", "input": {"file_path": "a"}})]
        path.write_text("\n".join(map(json.dumps, prefix)) + "\n")
        previous = self.extract("claude")
        self.assertEqual([row["id"] for row in previous["messages"]], ["u-" + first, "a-" + text_block])
        steer = queued("human", "Steer", second)
        final = assistant(answer, {"type": "text", "text": "New reply"})
        additions = [user(str(uuid4()), [{"type": "tool_result", "tool_use_id": "tool1", "content": "ok"}]),
                     {"type": "queue-operation", "operation": "remove", "content": "Steer"},
                     queued("agent", "hidden", str(uuid4())), queued("human", "notification", str(uuid4()), "task-notification"),
                     steer, final, steer, user(second, "Steer"), final,
                     user(str(uuid4()), "Steer")]
        with path.open("a") as f:
            f.writelines(json.dumps(row) + "\n" for row in additions)
        result = self.extract("claude", prevRev=previous["rev"])
        rows = result["messages"]
        self.assertEqual([row["role"] for row in rows], ["user", "assistant", "user", "assistant", "user"])
        self.assertEqual([row["text"] for row in rows if row["role"] == "user"], ["First", "Steer", "Steer"])
        self.assertEqual([row["id"] for row in rows[:4]], ["u-" + first, "a-" + text_block, "u-" + second, "a-" + answer])
        self.assertEqual(rows[1]["blocks"][1]["items"][0]["result"]["text"], "ok")
        self.assertEqual(rows[3]["blocks"], [{"kind": "markdown", "text": "New reply"}])
        archive = self.extract("claude", maxTurns=1, searchHistory={"query": "Steer", "before": rows[-1]["id"]})
        self.assertEqual([row["id"] for row in archive["messages"]], ["u-" + second])
        self.assertEqual(archive["matchContext"]["u-" + second]["id"], "a-" + answer)

    def test_project_search_uses_the_nearest_worktree_including_linked_gitfiles(self):
        repo = self.home / "repo"
        (repo / ".git").mkdir(parents=True)
        for root in [repo, repo / "linked", self.home / "plain"]:
            cwd = root / "src"
            cwd.mkdir(parents=True)
            if root.name == "linked":
                (root / ".git").write_text("gitdir: ../.git/worktrees/linked\n")
            folder = self.home / ".claude/projects" / re.sub("[^A-Za-z0-9]", "-", str(cwd))
            folder.mkdir(parents=True)
            (folder / (str(uuid4()) + ".jsonl")).write_text(json.dumps({"type": "user", "message": {"content": "Find this"}}))
            first = self.extract("claude", cwd=str(cwd))
            expected = os.path.normcase(str(cwd if root.name == "plain" else root))
            self.assertEqual(first["worktreeRoot"], expected)
            check = self.extract("claude", cwd=str(cwd), verifyProject=True, prevRev=first["rev"])
            self.assertTrue(check["unchanged"])
            self.assertEqual(check["worktreeRoot"], expected)

    def test_saved_tool_pages_across_harnesses(self):
        sid = str(uuid4())
        output = "先" * 4095 + "📝" + "the omitted error\n" + "z" * 4500
        text = {"type": "text", "text": output}
        def jsonl(path, records, mode="w"):
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open(mode, encoding="utf-8") as f:
                for row in records:
                    f.write(json.dumps(row) + "\n")
        self.copilot_log(sid, [
            ("tool.execution_start", {"toolCallId": "c", "toolName": "bash"}),
            ("tool.execution_complete", {"toolCallId": "c", "success": True, "result": {"contents": [text]}}),
        ])
        self.grok_session(sid, [
            ("tool_call", {"toolCallId": "c", "title": "Run"}),
            ("tool_call_update", {"toolCallId": "c", "content": [{"type": "content", "content": text}]}),
            ("tool_call_update", {"toolCallId": "c", "status": "completed"}),
        ])
        jsonl(self.rollout(sid, "Run"), [{"type": "response_item", "payload": payload} for payload in [
            {"type": "function_call", "call_id": "c", "name": "exec_command", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "c", "output": output}]], "a")
        jsonl(self.home / ".claude/projects/-repo" / (sid + ".jsonl"), [
            {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "c", "name": "Read", "input": {}}]}},
            {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "c", "content": [
                {"type": "image", "source": {"data": "excluded-media"}}, text]}]}}])
        jsonl(self.home / ".gemini/antigravity-cli/brain" / sid / ".system_generated/logs/transcript.jsonl", [
            {"type": "PLANNER_RESPONSE", "tool_calls": [{"name": "view_file", "args": {}}]},
            {"type": "VIEW_FILE", "status": "DONE", "content": output}])
        self.pi_file("paged.jsonl", [
            {"type": "message", "message": {"role": "assistant", "content": [{"type": "toolCall", "id": "c", "name": "bash"}]}},
            {"type": "message", "message": {"role": "toolResult", "toolCallId": "c", "content": [text]}}])
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session_part (message_id, session_id, ordinal, data);
                INSERT INTO session_v2 VALUES ('s','Example','/repo',1);
                INSERT INTO session_message VALUES ('u','s','user',1,1,'{"text":"Run"}'),
                    ('a','s','assistant',2,2,'{"content":[]}'),
                    ('a2','s','assistant',3,3,'{"content":[]}'),
                    ('u2','s','user',4,4,'{"text":"Next"}');
            """)
            db.execute("INSERT INTO session_part VALUES ('a2','s',0,?)", (json.dumps({
                "type": "tool", "tool": "bash", "state": {"status": "completed", "content": [text]}}),))
            db.commit()
        for agent in ("pi", "claude", "codex", "grok", "antigravity", "copilot", "opencode"):
            with self.subTest(agent=agent):
                opts = {"selectedSessionId": sid} if agent == "antigravity" else {}
                if agent in ("copilot", "grok"):
                    opts = {"launchSessionId": sid}
                data = self.extract(agent, **opts)
                msg = next(row for row in data["messages"] if row["role"] == "assistant")
                result = msg["blocks"][0]["items"][0]["result"]
                req = {"sessionId": data["sessionId"], "messageId": msg["id"], "block": 0, "item": 0, "ref": result["ref"]}
                self.assertEqual(result["length"], len(output))
                self.assertNotIn("the omitted error", json.dumps(data))
                pages = []
                for offset in (0, 4096, 8192):
                    page = self.extract(agent, outputPage={**req, "offset": offset}, prevRev=data["rev"], **opts)
                    self.assertEqual(set(page), {"ok", "sessionId", "outputPage"})
                    self.assertEqual(page["outputPage"]["offset"], offset)
                    pages.append(page["outputPage"]["text"])
                    self.assertLessEqual(len(pages[-1]), 4096)
                self.assertEqual("".join(pages), output)
                if agent == "claude":
                    for wrong in ({"ref": "changed"}, {"sessionId": "sibling"}, {"messageId": "other"},
                                  {"item": -1}, {"item": 1}, {"offset": 1}, {"offset": 16384}):
                        denied = self.extract(agent, outputPage={**req, "offset": 0, **wrong}, **opts)
                        self.assertFalse(denied["ok"])
                        self.assertNotIn("outputPage", denied)

    def test_tool_output_and_history_search_keep_only_visible_text(self):
        sid = str(uuid4())
        # GNU ls --hyperlink=always; its ST-delimited URI can dwarf the visible filename.
        link = "\x1b]8;;file://private-host/" + "p" * 2000 + "\x1b\\visible.txt\x1b]8;;\x1b\\"
        output = ("\x1b]0;private-title\x07" + link + "\t日本語\r\n"
                  "\x9d8;;http://hidden\x9cLabel\x9d8;;\x07 "
                  "\x1bPprivate\x07still-private\x1b\\OK\r\n"
                  "\x1b]9;4;1;25\x07Loading 25%\r\x1b[2KLoading 100%\r\r\n"
                  "A\x1b]0;interrupted\x1b[31mB\x1b[0m\x00\x07C\r\n"
                  "clipped\x1b]0;hidden again\nnext line\n"
                  "layer one: downloading\nlayer two: downloading\n"
                  "\x1b[2A\x1b[2Klayer one: extracting\n\x1b[2Klayer two: extracting\n"
                  "\x9b2A\x9b2Klayer one: ready\n\x9b2Klayer two: ready")
        self.copilot_log(sid, [
            ("user.message", {"content": "Run it"}),
            ("tool.execution_start", {"toolCallId": "read", "toolName": "powershell", "arguments": {"command": "ls"}}),
            ("tool.execution_complete", {"toolCallId": "read", "success": True, "result": {
                "contents": [{"type": "text", "text": output}]}}),
            ("user.message", {"content": "Next"}),
        ])
        turns = self.extract("copilot", launchSessionId=sid)["messages"]
        result = turns[1]["blocks"][0]["items"][0]["result"]
        self.assertEqual(result, {"status": "returned", "text": "visible.txt\t日本語\nLabel OK\nLoading 100%\nABC\nclipped\nnext line\nlayer one: ready\nlayer two: ready"})
        for query, expected in [("private-host", []), ("extracting", []), ("layer two: ready", [turns[1]["id"]]),
                                ("visible.txt", [turns[1]["id"]])]:
            found = self.extract("copilot", launchSessionId=sid,
                                 searchHistory={"query": query, "before": turns[2]["id"]})
            self.assertEqual([turn["id"] for turn in found["messages"]], expected)

    def test_codex_plan_revisions_and_tool_result(self):
        path = self.rollout(str(uuid4()), "Plan a change")
        def plan_call(call_id, status):
            return {"type": "function_call", "name": "update_plan", "call_id": call_id,
                    "arguments": json.dumps({"plan": [{"step": "Read files", "status": status}]})}
        events = [
            plan_call("p1", "in_progress"),
            {"type": "function_call_output", "call_id": "p1", "output": "Plan updated"},
            {"type": "function_call", "name": "exec_command", "call_id": "exec", "arguments": '{"cmd":"ls"}'},
            {"type": "function_call_output", "call_id": "exec", "output": "README.md"},
            plan_call("p2", "completed"),
            {"type": "message", "role": "assistant", "content": [
                {"type": "output_text", "text": "<proposed_plan>\n# Next steps\n\nShip.\n</proposed_plan>"}]},
        ]
        with path.open("a") as writer:
            for p in events:
                writer.write(json.dumps({"type": "response_item", "payload": p}) + "\n")
        blocks = self.extract("codex")["messages"][-1]["blocks"]
        self.assertEqual([b["kind"] for b in blocks], ["activities", "plan", "proposal"])
        self.assertEqual(blocks[0]["items"][1]["result"]["text"], "README.md")
        self.assertEqual(blocks[1]["steps"], [{"label": "Read files", "status": "completed"}])
        self.assertEqual(blocks[2]["text"], "# Next steps\n\nShip.")

    def test_codex_canonical_inputs_rollback_and_rerouted_model(self):
        path = self.rollout(str(uuid4()), "First request")
        def event(kind, **data):
            return {"type": "event_msg", "payload": {"type": kind, **data}}
        def message(role, text, turn):
            return {"type": "response_item", "payload": {"type": "message", "role": role,
                    "internal_chat_message_metadata_passthrough": {"turn_id": turn},
                    "content": [{"type": "text", "text": text}]}}
        records = [
            event("user_message", message="First request"), message("assistant", "First reply", "one"),
            message("user", "Hidden plugin context", "two"), event("user_message", message="Discard me"),
            message("user", "Discard me", "two"), message("assistant", "Old reply", "two"),
            event("thread_rolled_back", num_turns=1), event("user_message", message="Replacement request"),
            {"type": "turn_context", "payload": {"model": "default-model"}},
            event("model_reroute", to_model="actual-model"), message("assistant", "Partial reply", "three"),
            event("turn_aborted"),
        ]
        with path.open("a") as stream:
            stream.writelines(json.dumps(row) + "\n" for row in records)
        result = self.extract("codex", maxTurns=1)
        self.assertEqual(result["firstUser"]["text"], "First request")
        full = self.extract("codex", prevRev=result["rev"], maxTurns=40)
        self.assertFalse(full["unchanged"])
        self.assertEqual([m["text"] for m in full["messages"] if m["role"] == "user"], ["First request", "Replacement request"])
        self.assertEqual(full["messages"][-1]["model"], "actual-model")
        self.assertEqual(full["messages"][-1]["blocks"][-1]["items"][0]["title"], "Turn interrupted")
        self.assertNotIn("Old reply", json.dumps(full))

    def rewound_rollout(self):
        uid, chunk = str(uuid4()), str(uuid4())
        parent = self.rollout(uid, "Inherited request")
        prefix = parent.stat().st_size
        with parent.open("ab") as out:
            out.write(b'{"type":"event_msg","payload":{"type":"user_message","message":"Discarded suffix"}}\n')
        tip = parent.with_name(f"rollout-test-{uid}_{chunk}.jsonl")
        header = {"type": "session_meta", "payload": {"id": uid, "cwd": "/repo", "source": "cli",
                  "history_base": {"thread_id": uid, "end_byte_offset": prefix}}}
        latest = {"type": "event_msg", "payload": {"type": "user_message", "message": "New request"}}
        tip.write_text(json.dumps(header) + "\n" + json.dumps(latest) + "\n")
        return parent, tip, uid

    def test_codex_rewinds_read_only_inherited_prefix(self):
        parent, tip, uid = self.rewound_rollout()
        with closing(sqlite3.connect(self.home / ".codex/state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads (id, rollout_path)")
            db.execute("INSERT INTO threads VALUES (?,?)", (uid, str(tip)))
            db.commit()
        locks = self.home / ".codex/thread-writer-locks"
        locks.mkdir()
        with (locks / f"{uid}.lock").open("w") as lock:
            pid = self.target_process(lock.fileno()) if Path("/proc/self/fd").is_dir() else None
            # On platforms without /proc, evidence from the terminal selects the rewound file.
            result = self.extract("codex", pid=pid, fingerprint=["New request"])
            self.assertEqual(result["sessionId"], tip.name)
            self.assertEqual([m["text"] for m in result["messages"]], ["Inherited request", "New request"])
            parent.write_text("{}\n")
            self.assertTrue(self.extract("codex", pid=pid, fingerprint=["New request"], prevRev=result["rev"])["noSession"])

    @unittest.skipIf(sys.version_info < (3, 14), "compression.zstd requires Python 3.14+")
    def test_codex_rewinds_compressed_history_uses_uncompressed_offset(self):
        from compression import zstd
        parent, tip, _ = self.rewound_rollout()
        packed = parent.with_suffix(".jsonl.zst")
        packed.write_bytes(zstd.compress(parent.read_bytes()))
        parent.unlink()
        result = self.extract("codex", selectedSessionId=tip.name, maxTurns=1)
        self.assertEqual(result["firstUser"]["text"], "Inherited request")
        self.assertEqual(result["messages"][0]["text"], "New request")

        # A compressed candidate can also be identified directly by terminal output.
        self.rollout(str(uuid4()), "Another thread")
        found = self.extract("codex", fingerprint=["Discarded suffix"])
        self.assertEqual(found["sessionId"], packed.name)

    def test_codex_native_items_and_exact_user_whitespace(self):
        path = self.rollout(str(uuid4()), "  same text\n")
        def event(item):
            return {"type": "event_msg", "payload": {"type": "item_completed", "item": item}}
        def response(payload):
            return {"type": "response_item", "payload": payload}
        records = [
            {"type": "event_msg", "payload": {"type": "user_message", "message": "same text"}},
            event({"type": "UserMessage", "content": [{"type": "text", "text": "  same text\n"}, {"type": "local_image", "path": "hidden.png"}]}),
            response({"type": "function_call", "call_id": "c", "name": "exec_command", "arguments": '{"cmd":"my_tool"}'}),
            event({"type": "CommandExecution", "id": "c", "command": ["my_tool"], "exit_code": 4, "status": "failed", "aggregated_output": "bad flags"}),
            response({"type": "function_call_output", "call_id": "c", "output": "wrapper text"}),
            event({"type": "FileChange", "id": "p", "status": "declined", "stderr": "Approval declined", "changes": {"a": {}}}),
            response({"type": "custom_tool_call", "call_id": "p", "name": "apply_patch", "input": "*** Begin Patch\n*** Add File: a\n+b\n*** End Patch"}),
            event({"type": "CommandExecution", "id": "other", "command": ["ls"], "exit_code": 0, "status": "completed", "aggregated_output": "README.md"}),
        ]
        with path.open("a") as out:
            out.writelines(json.dumps(record) + "\n" for record in records)
        messages = self.extract("codex")["messages"]
        self.assertEqual(len(messages), 2)
        self.assertEqual((messages[0]["text"], messages[0]["attachments"]), ("  same text\n", 1))
        failed, patch, standalone = messages[1]["blocks"][0]["items"]
        self.assertEqual(failed["result"], {"status": "failed", "text": "bad flags"})
        self.assertEqual(patch["patch"]["file"], "a")
        self.assertEqual(patch["result"]["status"], "failed")
        self.assertEqual(standalone["result"], {"status": "completed", "text": "README.md"})
        self.assertTrue(self.extract("codex", cwd="/")["noSession"])

    def test_claude_custom_profile_and_generated_user_envelopes(self):
        config = self.home / "isolated profile"
        root = config / "projects/-repo-path"
        root.mkdir(parents=True)
        def user(text, **fields):
            return {"type": "user", "message": {"content": text}, **fields}
        records = [
            user("First request"), user("A private synthetic summary", isCompactSummary=True),
            {"type": "system", "subtype": "compact_boundary"}, user("[Request interrupted by user]"),
            user("<bash-input>echo hi</bash-input>"), user("<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>"),
            user("<command-message>review</command-message><command-name>/review</command-name><command-args>a b</command-args>"),
            user("<task-notification>background update</task-notification>"),
            user("<local-command-stdout>example</local-command-stdout>\nLiteral example above"),
            {"type": "custom-title", "customTitle": "Chosen name"}, {"type": "ai-title", "aiTitle": "Late generated name"},
            {"type": "assistant", "isApiErrorMessage": True, "message": {"model": "<synthetic>", "content": [{"type": "text", "text": "Unavailable"}]}},
        ]
        (root / "s.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        result = self.extract("claude", env={"CLAUDE_CONFIG_DIR": str(config)}, cwd="/repo_path", pid=None)
        self.assertEqual([m["text"] for m in result["messages"] if m["role"] == "user"],
                         ["First request", "!echo hi", "/review a b", "<local-command-stdout>example</local-command-stdout>\nLiteral example above"])
        self.assertEqual(result["title"], "Chosen name")
        self.assertEqual(result["messages"][-1]["blocks"][0]["items"][0]["result"], {"status": "failed", "text": "Unavailable"})

    def test_pi_errors_and_compaction_survive_empty_reply(self):
        self.pi_file("failure.jsonl", [
            {"type": "message", "message": {"role": "user", "content": "Try"}},
            {"type": "message", "message": {"role": "assistant", "content": [], "stopReason": "error", "errorMessage": "Model unavailable"}},
            {"type": "compaction", "summary": "Retained context"},
            {"type": "message", "message": {"role": "assistant", "stopReason": "aborted"}},
        ])
        items = self.extract("pi")["messages"][-1]["blocks"][0]["items"]
        self.assertEqual([item["title"] for item in items], ["Provider error", "Context compacted", "Turn interrupted"])
        self.assertEqual(items[0]["result"]["text"], "Model unavailable")

    def test_antigravity_only_pairs_unambiguous_tool_steps(self):
        uid = str(uuid4())
        folder = self.home / ".gemini/antigravity-cli/brain" / uid / ".system_generated/logs"
        folder.mkdir(parents=True)
        call = {"name": "view_file", "args": {"AbsolutePath": '"/repo/README.md"'}}
        records = [
            {"type": "PLANNER_RESPONSE", "tool_calls": [call]},
            {"type": "VIEW_FILE", "status": "DONE", "content": "First line"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [call, call]},
            {"type": "VIEW_FILE", "status": "DONE", "content": "Ambiguous"},
        ]
        (folder / "transcript.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        items = self.extract("antigravity", selectedSessionId=uid)["messages"][0]["blocks"][0]["items"]
        self.assertEqual(items[0]["result"], {"status": "completed", "text": "First line"})
        self.assertNotIn("result", items[1])
        self.assertNotIn("result", items[2])

    def test_opencode_legacy_schema_and_error_output(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session (id, title, directory, time_updated);
                CREATE TABLE message (id, session_id, time_created, data);
                CREATE TABLE part (id, message_id, time_created, data);
                INSERT INTO session VALUES ('s', 'Chat', '/repo', 1);
                INSERT INTO message VALUES ('m', 's', 1, '{"role":"assistant"}');
            """)
            part = {"type": "tool", "tool": "read", "state": {"status": "error", "error": "Missing", "input": {"path": "file"}}}
            db.execute("INSERT INTO part VALUES ('p', 'm', 1, ?)", (json.dumps(part),))
            db.commit()
        initial = self.extract("opencode")
        items = initial["messages"][0]["blocks"][0]["items"]
        self.assertEqual(items[0]["result"], {"status": "failed", "text": "Missing"})
        self.assertTrue(self.extract("opencode", prevRev=initial["rev"])["unchanged"])
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            part["state"] = {"status": "completed", "output": "Found after retry", "input": {"path": "file"}}
            db.execute("UPDATE part SET data=?", (json.dumps(part),))
            db.execute("INSERT INTO session VALUES ('other', 'Sibling chat', '/repo', 2)")
            db.commit()
        self.assertTrue(self.extract("opencode")["noSession"])
        updated = self.extract("opencode", fingerprint=["Found after retry"], prevRev=initial["rev"])
        self.assertEqual(updated["messages"][0]["blocks"][0]["items"][0]["result"]["text"], "Found after retry")

    def test_opencode_v2_history_uses_user_boundaries_and_native_results(self):
        root = self.home / "xdg data/opencode"
        root.mkdir(parents=True)
        dbfile = root / "profile.db"
        with closing(sqlite3.connect(dbfile)) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated, parent_id, time_archived, model);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                INSERT INTO session_v2 VALUES ('s','Main','/repo',1,NULL,NULL,'{"id":"model","providerID":"provider"}'),
                    ('child','Child','/repo',3,'s',NULL,NULL), ('archived','Old','/repo',2,NULL,10,NULL);
            """)
            def entry(seq, kind, **data):
                db.execute("INSERT INTO session_message VALUES (?,?,?,?,?,?)", (str(seq), "s", kind, seq, seq, json.dumps(data)))
            entry(1, "user", text="A" + "💻" * 3000 + "Z", files=[{"data": "do not send"}])
            entry(2, "user", text="Next")
            entry(3, "user", text="Last")
            for i in range(4, 31):
                entry(i, "assistant", content=[{"type": "text", "text": str(i)}])
            entry(31, "assistant", content=[
                {"type": "tool", "name": "read", "state": {"status": "completed", "content": [
                    {"type": "text", "text": "Output"}, {"type": "file", "url": "do not send"}]}},
                {"type": "tool", "name": "edit", "state": {"status": "error", "error": {"type": "denied", "message": "Denied"}}},
            ])
            entry(32, "compaction", status="completed", summary="Summary")
            entry(33, "assistant", content=[], error={"type": "aborted", "message": "Interrupted"})
            db.commit()
        opts = {"env": {"XDG_DATA_HOME": str(root.parent), "OPENCODE_DB": dbfile.name}, "pid": None}
        result = self.extract("opencode", maxTurns=1, **opts)
        self.assertEqual(result["sessionId"], "s")
        self.assertEqual(result["provider"], "provider")
        self.assertEqual(result["firstUser"]["attachments"], 1)
        self.assertEqual(len(result["firstUser"]["text"]), 2200)
        self.assertTrue(result["firstUser"]["text"].startswith("A"))
        self.assertTrue(result["firstUser"]["text"].endswith("Z"))
        self.assertNotIn("do not send", json.dumps(result))
        latest = result["messages"][0]
        self.assertEqual(latest["blocks"][0]["text"].split("\n\n"), list(map(str, range(4, 31))))
        items = latest["blocks"][1]["items"]
        self.assertEqual([i["result"] for i in items[:2]], [{"status": "completed", "text": "Output"}, {"status": "failed", "text": "Denied"}])
        self.assertEqual([i["title"] for i in items[2:]], ["Context compacted", "Turn interrupted"])
        earlier = self.extract("opencode", prevRev=result["rev"], maxTurns=10, **opts)
        self.assertFalse(earlier["hasEarlier"])
        self.assertEqual(earlier["messages"][-1], latest)
        self.assertNotIn("firstUser", earlier)
        self.assertTrue(self.extract("opencode", cwd="/", **opts)["noSession"])
        selected = self.extract("opencode", openCodeLaunchSession="child", **opts)
        self.assertEqual(selected["sessionId"], "child")
        switched = self.extract("opencode", openCodeLaunchSession="child", fingerprint=["Interrupted"], **opts)
        self.assertEqual(switched["sessionId"], "s")
        self.assertTrue(self.extract("opencode", openCodeLaunchSession="unresolved", **opts)["noSession"])

    def test_opencode_staged_undo_hides_persisted_turns_until_redo(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        for v2 in (False, True):
            with self.subTest(v2=v2), closing(sqlite3.connect(folder / f"undo-{v2}.db")) as db:
                table = "session_v2" if v2 else "session"
                db.execute(f"CREATE TABLE {table} (id, title, directory, time_updated, revert)")
                db.execute(f"INSERT INTO {table} VALUES ('s', 'Chat', '/repo', 1, NULL)")
                db.execute(f"INSERT INTO {table} VALUES ('other', 'Sibling', '/repo', 2, NULL)")
                if v2:
                    db.execute("CREATE TABLE session_message (id, session_id, type, seq, time_created, data)")
                    db.execute("CREATE TABLE session_part (message_id, session_id, ordinal, data)")
                    # Migrated databases can retain the same session's pre-undo v1 records.
                    db.executescript("""CREATE TABLE session (id, title, directory, time_updated);
                        CREATE TABLE message (id, session_id, time_created, data);
                        CREATE TABLE part (id, message_id, time_created, data);
                        INSERT INTO session VALUES ('s','Old copy','/repo',1);
                        INSERT INTO message VALUES ('b','s',1,'{"role":"user"}');
                        INSERT INTO part VALUES ('p','b',1,'{"type":"text","text":"Reverted prompt"}');""")
                else:
                    db.execute("CREATE TABLE message (id, session_id, time_created, data)")
                    db.execute("CREATE TABLE part (id, message_id, time_created, data)")
                # IDs are not compared lexically in v2. V1 uses id to break a timestamp tie.
                dropped = "long reverted output " * 100
                tool = {"type": "tool", "name": "read", "tool": "read", "state": {
                    "status": "completed", "output": dropped,
                    "content": [{"type": "text", "text": dropped}]}}
                for seq, (mid, kind, text) in enumerate([
                    ("z", "user", "Keep this prompt"), ("a", "assistant", "Keep this reply"),
                    ("b", "user", "Reverted prompt"), ("c", "assistant", None)]):
                    part = {"type": "text", "text": text} if text else tool
                    if v2:
                        data = {"text": text} if kind == "user" else {"content": []}
                        db.execute("INSERT INTO session_message VALUES (?,'s',?,?,?,?)",
                                   (mid, kind, seq, 10 - seq, json.dumps(data)))
                        if kind == "assistant":
                            db.execute("INSERT INTO session_part VALUES (?,'s',0,?)", (mid, json.dumps(part)))
                    else:
                        db.execute("INSERT INTO message VALUES (?,'s',?,?)",
                                   (mid, min(seq, 1), json.dumps({"role": kind})))
                        db.execute("INSERT INTO part VALUES (?,?,0,?)", (mid, mid, json.dumps(part)))
                db.commit()
                env = {"OPENCODE_DB": f"undo-{v2}.db"}
                def read(**opts):
                    return self.extract("opencode", selectedSessionId="s", env=env, **opts)
                before = read()
                last = before["messages"][-1]
                ref = last["blocks"][0]["items"][0]["result"]["ref"]
                output = {"sessionId": "s", "messageId": last["id"], "block": 0, "item": 0, "ref": ref, "offset": 0}
                self.assertTrue(read(outputPage=output)["ok"])
                def stage(mid):
                    db.execute(f"UPDATE {table} SET revert=? WHERE id='s'",
                               (json.dumps({"messageID": mid}) if mid else None,))
                    db.commit()
                stage("b")
                undone = read(prevRev=before["rev"])
                self.assertEqual([m["id"] for m in undone["messages"]], ["u-z", "a-a"])
                self.assertEqual(read(maxTurns=1)["firstUser"]["id"], "u-z")
                self.assertTrue(read(searchHistory={"query": "reverted", "before": "a-c"})["searchChanged"])
                self.assertFalse(read(outputPage=output)["ok"])
                for hidden in ("Reverted prompt", "long reverted output"):
                    self.assertTrue(self.extract("opencode", env=env, fingerprint=[hidden])["noSession"])
                self.assertEqual(self.extract("opencode", env=env, fingerprint=["Keep this reply"])["sessionId"], "s")
                stage("z")
                self.assertEqual(read(maxTurns=1)["messages"], [])
                stage(None)
                self.assertEqual(read(prevRev=undone["rev"])["messages"], before["messages"])
                self.assertTrue(read(outputPage=output)["ok"])

    def test_opencode_streamed_parts_select_the_session_and_refresh_current_and_earlier_history(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session_part (message_id, session_id, ordinal, data);
                INSERT INTO session_v2 VALUES ('s','One','/repo',1), ('other','Two','/repo',2);
                INSERT INTO session_message VALUES ('u','s','user',0,1,'{"text":"Question"}'),
                    ('a','s','assistant',1,2,'{"content":[]}'),
                    ('last','s','user',2,3,'{"text":"Continue"}');
                INSERT INTO session_part VALUES ('a','s',1,'{"type":"text","text":"stream marker"}'),
                    ('a','s',0,'{"type":"reasoning","text":"Observe first"}');
            """)
            request = {"fingerprint": ["stream marker"]}
            first = self.extract("opencode", **request)
            self.assertEqual(first["sessionId"], "s")
            self.assertEqual([b["kind"] for b in first["messages"][1]["blocks"]], ["activities", "markdown"])
            self.assertEqual(first["messages"][1]["blocks"][1]["text"], "stream marker")
            self.assertTrue(self.extract("opencode", prevRev=first["rev"], **request)["unchanged"])
            db.execute("UPDATE session_part SET data=? WHERE ordinal=1",
                       (json.dumps({"type": "text", "text": "stream marker complete"}),))
            db.commit()
            second = self.extract("opencode", prevRev=first["rev"], **request)
            self.assertEqual(second["messages"][1]["blocks"][1]["text"], "stream marker complete")
            archive = self.extract("opencode", searchHistory={"query": "complete", "before": "u-last"}, **request)
            self.assertEqual([m["id"] for m in archive["messages"]], ["a-a"])
            self.assertEqual(archive["matchContext"]["a-a"]["text"], "Question")

    def test_pi_tool_result_is_attached_to_assistant(self):
        folder = self.home / ".pi/agent/sessions/--repo--"
        folder.mkdir(parents=True)
        records = [
            {"type": "message", "message": {"role": "assistant", "content": [
                {"type": "toolCall", "id": "pi-call", "name": "bash", "arguments": {"command": "ls"}}]}},
            {"type": "message", "message": {"role": "toolResult", "toolCallId": "pi-call", "isError": False,
                                           "content": [{"type": "text", "text": "README.md"}]}},
        ]
        (folder / "pi.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        items = self.extract("pi")["messages"][0]["blocks"][0]["items"]
        self.assertEqual(items[0]["category"], "command")
        self.assertEqual(items[0]["result"], {"status": "returned", "text": "README.md"})

    def pi_file(self, filename, entries, cwd="/repo", directory=None):
        directory = directory or self.home / ".pi/agent/sessions/--repo--"
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / filename
        header = {"type": "session", "version": 3, "id": filename, "cwd": cwd}
        path.write_text("".join(json.dumps(e, ensure_ascii=False) + "\n" for e in [header, *entries]), encoding="utf8")
        return path

    def test_pi_progress_reads_only_this_branch_and_polls_extension_files_between_turns(self):
        goal_dir = self.home / "custom-goals"
        goal_dir.mkdir()
        def goal_file(goal_id, objective):
            path = goal_dir / f"active_goal_20260101_{goal_id}.md"
            value = {"id": goal_id, "objective": objective, "status": "active", "currentTaskId": "s",
                     "taskList": {"tasks": [{"id": "t", "title": "Implement", "status": "complete",
                       "subtasks": [{"id": "s", "title": "Verify", "status": "pending"}]}]}}
            path.write_text(json.dumps(value) + "\n# Goal Prompt\n")
            return path, value
        selected, goal = goal_file("mine", "Selected objective")
        goal_file("other", "Unrelated objective")
        focus = {"type": "custom", "customType": "pi-goal-focus"}
        entries = [{**focus, "id": "a", "parentId": None, "data": {"focusedGoalId": "mine", "storageRoot": str(goal_dir)}},
                   {**focus, "id": "b", "parentId": "a", "data": {"focusedGoalId": "other", "storageRoot": str(goal_dir)}},
                   {"id": "c", "parentId": "a", "type": "message", "message": {"role": "assistant", "content": [
                       {"type": "toolCall", "name": "subagent", "id": "call-id", "arguments": {}}]}}]
        session = self.pi_file("chat.jsonl", entries)
        temp = self.home / "extension"
        runs = temp / "async-subagent-runs"
        markers = runs / ".active-runs/tool-calls/call-id"
        markers.mkdir(parents=True)
        for run, owner in [("one", str(session)), ("other", "unrelated")]:
            (markers / run).touch()
            (runs / run).mkdir()
            (runs / run / "status.json").write_text(json.dumps({"sessionId": owner, "steps": [
                {"agent": run, "status": "running", "progressText": "Checking output"}]}))
        opts = {"env": {"PI_SUBAGENTS_TEMP_ROOT": str(temp)}}
        initial = self.extract("pi", **opts)
        progress = initial["progress"]
        self.assertEqual([(m["name"], m["status"]) for m in progress["members"]], [("one", "running")])
        self.assertEqual((progress["goal"]["objective"], progress["goal"]["current"], progress["goal"]["done"]),
                         ("Selected objective", "Verify", 1))
        opts.update(prevRev=initial["rev"], progressRev=initial["progressRev"], progressSource=initial["progressSource"])
        self.assertNotIn("progress", self.extract("pi", **opts))
        goal["status"] = "blocked"
        goal["pauseReason"] = "Waiting on verification"
        selected.write_text(json.dumps(goal))
        updated = self.extract("pi", **opts)
        self.assertTrue(updated["unchanged"])
        self.assertEqual(updated["progress"]["goal"]["status"], "blocked")
        (runs / "one/status.json").write_text("partial json")
        self.assertEqual(self.extract("pi", **opts)["progress"]["members"], [])
        self.pi_file("chat.jsonl", [*entries, {**focus, "id": "d", "parentId": "c", "data": {"focusedGoalId": None}}])
        self.assertIsNone(self.extract("pi", **opts)["progress"]["goal"])

    def test_codex_goal_and_spawn_edges_are_scoped_and_refresh_without_rollout_writes(self):
        thread, other = str(uuid4()), str(uuid4())
        self.rollout(thread, "Parent chat")
        base = self.home / ".codex"
        with closing(sqlite3.connect(base / "goals_1.sqlite")) as con:
            con.execute("CREATE TABLE thread_goals(thread_id,objective,status,token_budget,tokens_used)")
            con.executemany("INSERT INTO thread_goals VALUES(?,?,?,100,12)", [(thread, "Selected", "active"), (other, "Unrelated", "blocked")])
            con.commit()
        with closing(sqlite3.connect(base / "state_5.sqlite")) as con:
            con.execute("CREATE TABLE threads(id,agent_nickname,agent_role,updated_at)")
            con.execute("CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status)")
            con.execute("INSERT INTO threads VALUES('child','Mira','reviewer',1)")
            con.execute("INSERT INTO thread_spawn_edges VALUES(?,'child','open')", (thread,))
            con.commit()
        initial = self.extract("codex")
        self.assertEqual(initial["progress"]["goal"]["objective"], "Selected")
        self.assertEqual(initial["progress"]["members"], [{"name": "Mira", "detail": "reviewer", "status": "open"}])
        with closing(sqlite3.connect(base / "goals_1.sqlite")) as con:
            con.execute("DELETE FROM thread_goals WHERE thread_id=?", (thread,))
            con.commit()
        updated = self.extract("codex", prevRev=initial["rev"])
        self.assertTrue(updated["unchanged"])
        self.assertIsNone(updated["progress"]["goal"])

    def test_pi_follows_only_persisted_branch_with_current_settings_and_notices(self):
        self.pi_file("branches.jsonl", [
            {"id": "u", "parentId": None, "type": "message", "message": {"role": "user", "content": [
                {"type": "image", "data": "never serialize media"}]}},
            {"id": "a", "parentId": "u", "type": "message", "message": {"role": "assistant", "model": "old",
             "provider": "provider-a", "content": [{"type": "text", "text": "回答"}]}},
            {"id": "alt", "parentId": "a", "type": "message", "message": {"role": "user", "content": "discarded branch"}},
            {"id": "other", "parentId": "alt", "type": "thinking_level_change", "thinkingLevel": "minimal"},
            {"id": "shown", "parentId": "a", "type": "custom_message", "display": True, "customType": "Review",
             "content": [{"type": "text", "text": "保存済み"}, {"type": "image", "data": "never serialize media"}]},
            {"id": "hidden", "parentId": "shown", "type": "custom_message", "display": False, "content": "hidden message"},
            {"id": "system", "parentId": "hidden", "type": "custom", "customType": "internal", "data": "hidden data"},
            {"id": "m", "parentId": "system", "type": "model_change", "provider": "provider-b", "modelId": "org/next"},
            {"id": "level", "parentId": "m", "type": "thinking_level_change", "thinkingLevel": "high"},
        ])
        result = self.extract("pi")
        self.assertEqual([result[k] for k in ("model", "modelId", "provider", "thinkingLevel")],
                         ["org/next • high", "org/next", "provider-b", "high"])
        self.assertEqual(len(result["messages"]), 2)
        self.assertEqual(result["messages"][0]["attachments"], 1)
        self.assertEqual(result["messages"][1]["model"], "old")
        reply, activity = result["messages"][1]["blocks"]
        self.assertEqual(reply["text"], "回答")
        self.assertEqual(activity["items"], [{"kind": "notice", "title": "Review", "detail": "保存済み"}])
        for excluded in ["discarded", "never serialize", "hidden message", "hidden data"]:
            self.assertNotIn(excluded, json.dumps(result))

    def test_pi_rendered_evidence_beats_mtime_and_rejects_ambiguous_siblings(self):
        def user(content):
            return [{"id": "u", "parentId": None, "type": "message", "message": {"role": "user", "content": content}}]
        text = "Selected **unique** screen `evidence` with punctuation intact"
        self.pi_file("visible.jsonl", user(text))
        self.pi_file("newer.jsonl", user("Unrelated conversation"))
        screen = ["selecteduniquescreenevidencewithpunctuationintact"]
        selected = self.extract("pi", piScreen=screen)
        self.assertEqual(selected["sessionId"], "visible.jsonl")
        self.assertTrue(self.extract("pi", piScreen=screen, prevRev=selected["rev"])["unchanged"])
        redrawn = self.extract("pi", piScreen=[*screen, "anewterminalactivityindicator"], prevRev=selected["rev"])
        self.assertTrue(redrawn["unchanged"])
        self.assertNotEqual(redrawn["rev"], selected["rev"])
        self.assertFalse(self.extract("pi", piScreen=screen, prevRev=selected["rev"], maxTurns=80)["unchanged"])
        self.pi_file("sibling.jsonl", user(text))
        self.assertTrue(self.extract("pi", piScreen=screen, prevRev=selected["rev"])["noSession"])
        self.assertTrue(self.extract("pi", piScreen=["unrelatedbutlongenough"])["noSession"])
        self.assertEqual(self.extract("pi", selectedSessionId="newer.jsonl")["sessionId"], "newer.jsonl")

    def test_pi_custom_directory_and_stale_start(self):
        config = self.home / ".pi/agent"
        config.mkdir(parents=True)
        directory = self.home / "custom sessions"
        (config / "settings.json").write_text(json.dumps({"sessionDir": str(directory)}))
        self.pi_file("wrong.jsonl", [], cwd="/another", directory=directory)
        selected = self.pi_file("old.jsonl", [], directory=directory)
        os.utime(selected, (10000, 10000))
        self.assertTrue(self.extract("pi", createdMs=20000000)["noSession"])
        self.assertEqual(self.extract("pi", createdMs=20000000, isResumed=True)["sessionId"], "old.jsonl")

    def test_pi_default_directory_encoding_collision_is_rejected(self):
        self.pi_file("sibling.jsonl", [], cwd="/work/tree", directory=self.home / ".pi/agent/sessions/--work-tree--")
        self.assertTrue(self.extract("pi", cwd="/work-tree")["noSession"])

    def test_pi_finds_active_session_in_a_large_project_archive(self):
        for i in range(67):
            path = self.pi_file(f"archive-{i}.jsonl", [])
            with path.open("r+b") as stream:
                stream.seek(512 * 1024)
                stream.write(b"\n")
        with path.open("a", encoding="utf8") as stream:
            stream.write(json.dumps({"type": "message", "message": {"role": "user",
                "content": "Unique visible request in the large archive"}}) + "\n")
        result = self.extract("pi", piScreen=["uniquevisiblerequestinthelargearchive"])
        self.assertEqual(result["sessionId"], path.name)

    def test_pi_explicit_session_resolves_at_launch_and_follows_new_and_resume(self):
        shell, saved, external = self.home / "nested/shell", self.home / "project", self.home / "external"
        shell.mkdir(parents=True)
        saved.mkdir()
        def write(directory, name, text):
            return self.pi_file(name, [{"type": "message", "message": {"role": "user", "content": text}}],
                                cwd=str(saved), directory=directory)
        original = write(external, "explicit history.jsonl", "Original explicit conversation in another working directory")
        args = {"cwd": str(saved), "piLaunchCwd": str(shell),
                "piSessionArgs": ["--session", os.path.relpath(original, shell)]}
        self.assertEqual(self.extract("pi", **args)["sessionId"], original.name)
        new = write(external, "after-new.jsonl", "A brand new conversation saved next to the external file")
        result = self.extract("pi", **args, piScreen=["abrandnewconversationsavednexttotheexternalfile"])
        self.assertEqual(result["sessionId"], new.name)
        self.assertEqual(self.extract("pi", **args, piScreen=["originalexplicitconversationinanotherworkingdirectory"],
                                      prevRev=result["rev"])["sessionId"], original.name)
        elsewhere = self.home / "configured sessions"
        selected = write(elsewhere, "after-resume.jsonl", "A different resumed conversation in the configured session store")
        resume = {**args, "piSessionArgs": [*args["piSessionArgs"], "--session-dir", str(elsewhere)]}
        self.assertEqual(self.extract("pi", **resume, piScreen=["adifferentresumedconversationintheconfiguredsessionstore"])["sessionId"], selected.name)
        self.assertTrue(self.extract("pi", **resume, piScreen=["insufficientevidencetoshowanyhistory"])["noSession"])
        self.assertTrue(self.extract("pi", **{**resume, "piSessionArgs": [*resume["piSessionArgs"], "--no-session"]})["noSession"])

    def test_pi_explicit_id_uses_unique_header_and_never_selects_unrelated_singleton(self):
        self.pi_file("other.jsonl", [], directory=self.home / ".pi/agent/sessions/--repo--")
        unresolved = self.extract("pi", piSessionArgs=["--session", "unknown"])
        self.assertTrue(unresolved["noSession"])
        found = self.pi_file("specific-history.jsonl", [], directory=self.home / ".pi/agent/sessions/--repo--")
        args = ["--session", "specific"]
        os.utime(self.home / ".pi/agent/sessions/--repo--/other.jsonl", (10, 10))
        self.assertEqual(self.extract("pi", piSessionArgs=args, createdMs=100000)["sessionId"], found.name)
        self.pi_file("specific-other.jsonl", [])
        self.assertTrue(self.extract("pi", piSessionArgs=args)["noSession"])


if __name__ == "__main__":
    unittest.main()
