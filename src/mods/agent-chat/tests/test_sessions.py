"""Regression tests for the extractor that runs on the terminal's machine."""

import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from uuid import uuid4

EXTRACTOR = (
    Path(__file__).resolve().parents[1] / "mods/agent-chat/agents/session_extractor.py"
).read_text(encoding="utf8")


def merge_delta(previous, delta):
    """Mirrors mergeSessionMessages in core/conversation.js."""
    end = delta["dropHead"] + delta["keepCount"]
    rest = delta["messages"]
    if "keepBlocks" in delta:
        base = previous[end]
        assert base["id"] == rest[0]["id"]
        rest = [
            {
                **rest[0],
                "blocks": base["blocks"][: delta["keepBlocks"]] + rest[0]["blocks"],
            }
        ] + rest[1:]
    return previous[delta["dropHead"] : end] + rest


class SessionTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name).resolve()
        self.helper = self.home / "extract.py"
        self.helper.write_text(EXTRACTOR, encoding="utf-8")

    def extract(self, agent, env=None, **options):
        req = {"agent": agent, "cwd": "/repo", "pid": None, **options}
        result = subprocess.run(
            [sys.executable, str(self.helper), json.dumps(req)],
            env={
                **os.environ,
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
                "PYTHONUTF8": "1",
                **(env or {}),
            },
            capture_output=True,
            encoding="utf-8",
            check=True,
        )
        return json.loads(result.stdout)

    def target_process(self, *fds, **env):
        process = subprocess.Popen(
            [sys.executable, "-c", "import sys; sys.stdin.buffer.read()"],
            stdin=subprocess.PIPE,
            pass_fds=fds,
            env={
                **os.environ,
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
                **env,
            },
        )
        self.addCleanup(process.wait)
        assert process.stdin is not None
        self.addCleanup(process.stdin.close)
        return process.pid

    def rollout(self, uid, text):
        path = self.home / ".codex/sessions/2026/12/06" / f"rollout-test-{uid}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        records = [
            {
                "type": "session_meta",
                "payload": {"id": uid, "cwd": "/repo", "source": "cli"},
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": text}],
                },
            },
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

    @unittest.skipUnless(Path("/proc/self/fd").is_dir(), "Linux writer-lock ownership")
    def test_codex_writer_lock_survives_stale_rollout_metadata(self):
        uid = str(uuid4())
        locks = self.home / ".codex/thread-writer-locks"
        locks.mkdir(parents=True)
        with (locks / f"{uid}.lock").open("w") as lock:
            pid = self.target_process(lock.fileno())
            first = self.rollout(uid, "Original")
            sibling = self.rollout(str(uuid4()), "Another tab")
            db = self.home / ".codex/state_5.sqlite"
            with closing(sqlite3.connect(db)) as con:
                con.execute(
                    "CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)"
                )
                con.execute("INSERT INTO threads VALUES (?, ?)", (uid, str(sibling)))
                con.commit()
                self.assertEqual(
                    self.extract("codex", pid=pid)["sessionId"], first.name
                )
                revised = self.rollout(uid + "_" + str(uuid4()), "Rewound")
                con.execute("UPDATE threads SET rollout_path=?", (str(revised),))
                con.commit()
                self.assertEqual(
                    self.extract("codex", pid=pid)["sessionId"], revised.name
                )

    def test_attached_codex_side_chat_is_not_a_primary_transcript(self):
        main_id = str(uuid4())
        main = self.rollout(main_id, "First question")
        side = self.rollout(str(uuid4()), "Side question")
        rows = [json.loads(s) for s in side.read_text().splitlines()]
        rows[0]["payload"].update(
            thread_source="tui_side_chat", attached_thread=True, forked_from_id=main_id
        )
        side.write_text("".join(json.dumps(r) + "\n" for r in rows))
        result = self.extract("codex")
        self.assertEqual(result["sessionId"], main.name)
        self.assertEqual([c["id"] for c in result["candidates"]], [main.name])

    def fresh_agent_pid(self):
        if sys.platform == "win32" or Path("/proc/self/stat").is_file():
            return self.target_process()
        proc = self.home / "proc"
        pid = 42
        folder = proc / str(pid)
        folder.mkdir(parents=True, exist_ok=True)
        (proc / "stat").write_text(f"btime {int(time.time()) - 60}\n")
        ticks = 60 * os.sysconf("SC_CLK_TCK")
        (folder / "stat").write_text(f"{pid} (agent) S " + "0 " * 18 + str(ticks))
        self.helper.write_text(
            EXTRACTOR.replace('Path("/proc")', f"Path({str(proc)!r})").replace(
                'Path("/proc/stat")', f"Path({str(proc / 'stat')!r})"
            ),
            encoding="utf-8",
        )
        return pid

    def test_fresh_agents_in_reused_shells_do_not_claim_earlier_logs(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        claude = folder / (str(uuid4()) + ".jsonl")
        claude.write_text(
            json.dumps({"type": "user", "message": {"content": "Other Claude"}}) + "\n"
        )
        codex = self.rollout(str(uuid4()), "Other Codex")
        stamp = time.time() - 80
        for agent, path in (("claude", claude), ("codex", codex)):
            with self.subTest(agent=agent):
                os.utime(path, (stamp, stamp))
                options = dict(
                    pid=self.fresh_agent_pid(), createdMs=int((stamp - 120) * 1000)
                )
                result = self.extract(agent, **options)
                self.assertTrue(result.get("noSession"), result.get("sessionId"))
                resumed = self.extract(agent, isResumed=True, **options)
                self.assertTrue(resumed.get("ok"), resumed)
                self.assertEqual(
                    resumed["messages"][0]["text"], "Other " + agent.capitalize()
                )

    def test_claude_uses_pid_and_reports_requested_edits(self):
        uid = str(uuid4())
        sessions = self.home / ".claude/sessions"
        sessions.mkdir(parents=True)
        pid = self.target_process()
        (sessions / f"{pid}.json").write_text(
            json.dumps({"sessionId": uid, "pid": pid})
        )
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        records = [
            {"type": "user", "message": {"content": "Change the status"}},
            {
                "type": "assistant",
                "message": {
                    "model": "example",
                    "content": [
                        {
                            "type": "tool_use",
                            "name": "Edit",
                            "input": {
                                "file_path": "status.md",
                                "old_string": "Status: pending",
                                "new_string": "Status: ready",
                            },
                        },
                        {"type": "text", "text": "Updated."},
                    ],
                },
            },
        ]
        (folder / f"{uid}.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in records)
        )
        (folder / "newer.jsonl").write_text("{}\n")
        result = self.extract("claude", pid=pid, maxTurns=1)
        self.assertEqual(result["sessionId"], uid)
        self.assertTrue(result["hasEarlier"])
        patch = result["messages"][0]["blocks"][0]["items"][0]["patch"]
        self.assertEqual(
            (patch["file"], patch["added"], patch["removed"]), ("status.md", 1, 1)
        )
        self.assertEqual(patch["lines"][-2:], ["-Status: pending", "+Status: ready"])

    def test_claude_uses_the_completed_turn_duration_excluding_approval_waits(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / f"{uuid4()}.jsonl"
        rows = [
            {"type": "system", "subtype": "turn_duration", "durationMs": 123},
            {
                "type": "user",
                "timestamp": "2026-12-16T03:21:54Z",
                "message": {"content": "Create file"},
            },
            {
                "type": "assistant",
                "timestamp": "2026-12-16T03:22:20Z",
                "message": {"content": [{"type": "text", "text": "Done"}]},
            },
            {"type": "system", "subtype": "turn_duration", "durationMs": 1165},
            {
                "type": "system",
                "subtype": "turn_duration",
                "durationMs": 300,
                "isSidechain": True,
            },
            {"type": "system", "subtype": "turn_duration", "durationMs": -1},
            {"type": "user", "message": {"content": "Again"}},
            {
                "type": "assistant",
                "message": {"content": [{"type": "text", "text": "Ready"}]},
            },
        ]
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        messages = self.extract("claude")["messages"]
        self.assertEqual(len(messages), 4)
        self.assertEqual(messages[1]["durationMs"], 1165)
        self.assertNotIn("durationMs", messages[-1])

        checkpoint = next((self.home / ".herdr-agent-chat-state").glob("chk-*.json"))
        cached = json.loads(checkpoint.read_text())
        cached["v"] = 1
        cached["turns"][1].pop("durationMs")
        checkpoint.write_text(json.dumps(cached))
        self.assertEqual(self.extract("claude")["messages"][1]["durationMs"], 1165)

    def test_codex_questions_follow_results_and_delayed_replies(self):
        path = self.rollout(str(uuid4()), "Choose the layout")

        def send(**payload):
            with path.open("a") as out:
                print(
                    json.dumps(
                        {"type": "response_item", "payload": payload},
                        ensure_ascii=False,
                    ),
                    file=out,
                )

        qs = [
            {
                "id": "tone",
                "question": "テーマは？",
                "options": [
                    {"label": "青", "description": "落ち着いた配色"},
                    {"label": "赤", "description": "強い配色"},
                ],
            },
            {
                "id": "copy",
                "question": "Add a title?",
                "options": [{"label": "Yes"}, {"label": "No"}],
            },
        ]
        send(
            type="function_call",
            call_id="call",
            name="request_user_input",
            arguments=json.dumps({"questions": qs}),
        )
        initial = self.extract("codex")
        group = initial["messages"][-1]["blocks"][0]
        self.assertEqual(group["kind"], "questions")
        self.assertTrue(group["pending"])
        self.assertFalse(group["async"])
        self.assertEqual(group["questions"][0]["options"], qs[0]["options"])
        response = {
            "answers": {
                "copy": {"answers": ["Yes", "user_note: Use a short title"]},
                "tone": {"answers": ["青"]},
            }
        }
        send(type="function_call_output", call_id="call", output=json.dumps(response))
        delta = self.extract(
            "codex", prevSessionId=path.name, prevRev=initial["rev"], allowDelta=True
        )
        messages = merge_delta(initial["messages"], delta)
        self.assertEqual(self.extract("codex")["messages"], messages)
        answered = messages[-1]["blocks"][0]
        self.assertFalse(answered["pending"])
        self.assertEqual(
            [q["answers"] for q in answered["questions"]],
            [["青"], ["Yes", "user_note: Use a short title"]],
        )
        pending = {"title": "続けますか？", "options": ["はい", "いいえ"]}
        send(
            type="function_call",
            call_id="ask",
            name="request_user_input_async",
            arguments=json.dumps({"questions": [pending, {"title": "Why?"}]}),
        )
        send(type="function_call_output", call_id="ask", output='{"accepted":true}')
        group = self.extract("codex")["messages"][-1]["blocks"][-1]
        self.assertTrue(group["async"])
        self.assertTrue(group["pending"])
        self.assertEqual(group["questions"][1]["options"], [])
        self.assertEqual(
            [opt["label"] for opt in group["questions"][0]["options"]],
            ["はい", "いいえ"],
        )

        def reply(key, question="続けますか？", answer="いいえ"):
            row = dict(questionItemId=json.dumps(key), question=question, answer=answer)
            return (
                "<send_user_message_question_reply>\n"
                + json.dumps([row])
                + "\n</send_user_message_question_reply>"
            )

        send(
            type="message",
            role="user",
            content=[
                {
                    "type": "input_text",
                    "text": reply(["request_user_input_async", "ask", 0]),
                }
            ],
        )
        first = self.extract("codex")
        self.assertEqual(len(first["messages"]), 2)
        block = first["messages"][-1]["blocks"][-1]
        self.assertTrue(block["pending"])
        self.assertEqual(block["questions"][0]["answers"], ["いいえ"])
        self.assertNotIn("answers", block["questions"][1])
        last = self.extract("codex", maxTurns=1)
        self.assertEqual(last["messages"][-1]["text"], "続けますか？\nいいえ")
        for key, title in [
            (["request_user_input_async", "other", 1], "Why?"),
            (["request_user_input_async", "ask", 1], "Elsewhere"),
        ]:
            send(
                type="message",
                role="user",
                content=[{"type": "input_text", "text": reply(key, title)}],
            )
        prior = self.extract("codex")
        self.assertTrue(prior["messages"][1]["blocks"][-1]["pending"])
        self.assertEqual(prior["messages"][-1]["text"], "Elsewhere\nいいえ")
        send(
            type="message",
            role="user",
            content=[
                {
                    "type": "input_text",
                    "text": reply(
                        ["request_user_input_async", "ask", 1], "Why?", "Done"
                    ),
                }
            ],
        )
        delta = self.extract(
            "codex", prevSessionId=path.name, prevRev=prior["rev"], allowDelta=True
        )
        messages = merge_delta(prior["messages"], delta)
        self.assertEqual(messages, self.extract("codex")["messages"])
        answered = messages[1]["blocks"][-1]
        self.assertFalse(answered["pending"])
        self.assertEqual(messages[-1]["text"], "Why?\nDone")
        self.assertEqual(
            [q["answers"] for q in answered["questions"]], [["いいえ"], ["Done"]]
        )
        self.assertNotIn("questionItemId", json.dumps(messages))
        self.assertNotIn('"ask"', json.dumps(messages))
        with path.open("a") as stream:
            print(
                json.dumps(
                    {
                        "type": "event_msg",
                        "payload": {"type": "thread_rolled_back", "num_turns": 1},
                    }
                ),
                file=stream,
            )
        self.assertEqual(self.extract("codex")["messages"], prior["messages"])
        for raw in (
            reply(["other", "ask", 0]),
            reply(["request_user_input_async", "ask", -1], "Why?"),
            "<send_user_message_question_reply>[</send_user_message_question_reply>",
            "Keep my literal " + reply(["request_user_input_async", "ask", 0]),
        ):
            send(
                type="message",
                role="user",
                content=[{"type": "input_text", "text": raw}],
            )
            self.assertEqual(self.extract("codex")["messages"][-1]["text"], raw)

    def test_claude_questions_match_text_and_ignore_the_order_of_answers(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / f"{uuid4()}.jsonl"
        call = {
            "type": "tool_use",
            "id": "q",
            "name": "AskUserQuestion",
            "input": {
                "questions": [
                    {
                        "question": "形式は？",
                        "header": "Format",
                        "multiSelect": True,
                        "options": [{"label": "PDF"}, {"label": "HTML"}],
                    },
                    {"question": "Title?"},
                ]
            },
        }
        result = {
            "type": "tool_result",
            "tool_use_id": "q",
            "content": "Your answers have been recorded.",
        }
        rows = [
            {"type": "assistant", "message": {"content": [call]}},
            {
                "type": "user",
                "message": {"content": [result]},
                "toolUseResult": {
                    "answers": {"Title?": "見出し", "形式は？": "HTML, PDF"}
                },
            },
        ]
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        block = self.extract("claude")["messages"][0]["blocks"][0]
        self.assertEqual(block["kind"], "questions")
        self.assertFalse(block["pending"])
        self.assertEqual(
            [q["answers"] for q in block["questions"]], [["HTML, PDF"], ["見出し"]]
        )

    def test_pi_questions_show_labels_and_custom_answers_by_id(self):
        call = {
            "type": "toolCall",
            "name": "questionnaire",
            "id": "pi-question",
            "arguments": {
                "questions": [
                    {
                        "id": "c",
                        "prompt": "Colour?",
                        "options": [{"label": "Red", "value": "r"}],
                    },
                    {"id": "h", "prompt": "見出しは？"},
                ]
            },
        }
        result = {
            "role": "toolResult",
            "toolCallId": "pi-question",
            "details": {
                "answers": [
                    {
                        "id": "h",
                        "label": "作業の履歴",
                        "value": "作業の履歴",
                        "wasCustom": True,
                    },
                    {"id": "c", "label": "Red", "value": "r"},
                ]
            },
            "content": [{"type": "text", "text": "Submitted."}],
        }
        self.pi_file(
            "qa.jsonl",
            [
                {
                    "type": "message",
                    "message": {"role": "assistant", "content": [call]},
                },
                {"type": "message", "message": result},
            ],
        )
        group = self.extract("pi")["messages"][0]["blocks"][0]
        self.assertFalse(group["pending"])
        self.assertEqual(
            [q["answers"] for q in group["questions"]], [["Red"], ["作業の履歴"]]
        )

    def test_opencode_question_answers_preserve_multiple_selections_in_order(self):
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
            state = {
                "input": {
                    "questions": [
                        {
                            "header": "tools",
                            "question": "Which tools?",
                            "multiple": True,
                        },
                        {"header": "other", "question": "Other?"},
                    ]
                },
                "metadata": {"answers": [["First", "Second"], ["自由記入"]]},
                "status": "completed",
                "output": "User has answered.",
            }
            db.execute(
                "INSERT INTO part VALUES ('p', 'm', 1, ?)",
                (json.dumps({"type": "tool", "tool": "question", "state": state}),),
            )
            db.commit()
        block = self.extract("opencode")["messages"][0]["blocks"][0]
        self.assertFalse(block["pending"])
        self.assertEqual(
            [q["answers"] for q in block["questions"]],
            [["First", "Second"], ["自由記入"]],
        )

    def test_grok_questions_keep_updates_multiple_picks_and_typed_answers(self):
        sid = str(uuid4())
        cid = "ask"
        questions = [
            {
                "question": "Which files?",
                "options": [
                    {"label": "Summary", "description": "Overview"},
                    {"label": "Index"},
                ],
            },
            {"question": "色は？", "options": [{"label": "青"}, {"label": "赤"}]},
        ]
        self.grok_session(
            sid,
            [
                (
                    "user_message_chunk",
                    {"content": {"type": "text", "text": "Choose export settings"}},
                ),
                (
                    "tool_call",
                    {
                        "toolCallId": cid,
                        "_meta": {"x.ai/tool": {"name": "ask_user_question"}},
                    },
                ),
                (
                    "tool_call_update",
                    {
                        "toolCallId": cid,
                        "status": "in_progress",
                        "rawInput": {
                            "variant": "AskUserQuestion",
                            "questions": questions,
                        },
                    },
                ),
                (
                    "tool_call_update",
                    {
                        "toolCallId": cid,
                        "status": "completed",
                        "rawOutput": {
                            "type": "AskUserQuestion",
                            "UserAnswered": {
                                "answers": [
                                    {
                                        "question": "Which files?",
                                        "picked": ["Summary", "Index"],
                                    },
                                    {
                                        "question": "色は？",
                                        "picked": [],
                                        "typed": "深い緑",
                                    },
                                ]
                            },
                        },
                    },
                ),
            ],
        )
        (block,) = self.extract("grok", launchSessionId=sid)["messages"][-1]["blocks"]
        self.assertEqual(block["kind"], "questions")
        self.assertFalse(block.get("pending"))
        first, second = block["questions"]
        self.assertEqual(
            first["options"][0], {"label": "Summary", "description": "Overview"}
        )
        self.assertEqual(first["answers"], ["Summary", "Index"])
        self.assertEqual(second["answers"], ["深い緑"])

    def test_copilot_questions_follow_schema_titles_in_detailed_results(self):
        sid = str(uuid4())
        tool = {
            "toolName": "ask_user",
            "toolCallId": "user-choice",
            "arguments": {
                "message": "Choose export settings.",
                "requestedSchema": {
                    "properties": {
                        "formats": {
                            "type": "array",
                            "title": "Which formats?",
                            "items": {
                                "anyOf": [
                                    {"const": "md", "title": "Markdown"},
                                    {"const": "svg", "title": "SVG"},
                                ]
                            },
                        },
                        "preview": {"type": "boolean", "title": "Open preview?"},
                        "name": {
                            "type": "string",
                            "title": "表の見出し",
                            "description": "どの見出しを表示しますか？",
                        },
                    }
                },
            },
        }
        self.copilot_log(
            sid,
            [
                ("user.message", {"content": "Export"}),
                ("assistant.message", {"toolRequests": [{**tool, "name": "ask_user"}]}),
                ("tool.execution_start", tool),
                (
                    "tool.execution_complete",
                    {
                        "toolCallId": "user-choice",
                        "success": True,
                        "result": {
                            "content": "User responded: formats=md,svg, preview=false, name=結果",
                            "detailedContent": "User responded:\nWhich formats?: Markdown, SVG\nOpen preview?: false\n表の見出し: 結果\n集計",
                        },
                    },
                ),
            ],
        )
        (block,) = self.extract("copilot", launchSessionId=sid)["messages"][-1][
            "blocks"
        ]
        self.assertEqual(block["kind"], "questions")
        self.assertEqual(block["prompt"], "Choose export settings.")
        first, second, third = block["questions"]
        self.assertEqual([q["label"] for q in first["options"]], ["Markdown", "SVG"])
        self.assertEqual(first["answers"], ["Markdown, SVG"])
        self.assertEqual(second["answers"], ["false"])
        self.assertEqual(third["description"], "どの見出しを表示しますか？")
        self.assertEqual(third["answers"], ["結果\n集計"])

    def test_antigravity_pairs_compact_and_full_questions_with_saved_answers(self):
        questions = [
            {
                "question": "Which colour?",
                "options": ["Blue", "Red"],
                "is_multi_select": False,
            },
            {"question": "見出し", "options": [], "is_multi_select": False},
        ]
        header = "Created At: 10:00\nCompleted At: 10:01\nDuration: 1m\n"
        reply = {
            "type": "GENERIC",
            "source": "MODEL",
            "status": "DONE",
            "content": header + "A1: Red\nA2: お知らせ\n一覧",
        }

        def extend(uid, log, *records):
            with log.open("a", encoding="utf-8") as stream:
                for record in records:
                    stream.write(json.dumps(record) + "\n")
            saved = self.extract("antigravity", selectedSessionId=uid)
            return saved["messages"][-1]["blocks"]

        for encoded, name in [
            (True, "transcript.jsonl"),
            (False, "transcript_full.jsonl"),
        ]:
            uid = str(uuid4())
            folder = (
                self.home
                / ".gemini/antigravity-cli/brain"
                / uid
                / ".system_generated/logs"
            )
            folder.mkdir(parents=True)
            log = folder / name
            args = {"questions": json.dumps(questions) if encoded else questions}
            call = {"name": "ask_question", "args": args}
            request = {"type": "PLANNER_RESPONSE", "tool_calls": [call]}

            (pending,) = extend(
                uid,
                log,
                request,
                {**reply, "source": "USER_EXPLICIT"},
                {**reply, "content": header + "A1: other"},
            )
            self.assertEqual(pending["kind"], "questions")
            self.assertTrue(pending["pending"])
            self.assertEqual(pending["questions"][0]["options"][1]["label"], "Red")
            (answered,) = extend(uid, log, reply)
            self.assertFalse(answered["pending"])
            self.assertEqual(
                [q["answers"] for q in answered["questions"]],
                [["Red"], ["お知らせ\n一覧"]],
            )
            _, left, right = extend(
                uid, log, {**request, "tool_calls": [call, call]}, reply
            )
            self.assertTrue(left["pending"])
            self.assertTrue(right["pending"])

    def test_large_activity_groups_page_without_discarding_prose_or_tool_output(self):
        log = self.rollout(str(uuid4()), "Read the files")

        def write(kind, **fields):
            row = {"type": "response_item", "payload": {"type": kind, **fields}}
            with log.open("a") as stream:
                print(json.dumps(row), file=stream)

        def call(i):
            write(
                "function_call",
                name="read_file",
                arguments=json.dumps({"path": "file " + str(i)}),
                call_id=str(i),
            )
            write(
                "function_call_output",
                call_id=str(i),
                output=f"step {i} " + "💬" * 4100,
            )

        def prose(text):
            write(
                "message",
                role="assistant",
                content=[{"type": "output_text", "text": text}],
            )

        prose("Before")
        for i in range(74):
            call(i)
        prose("After")
        initial = self.extract("codex")
        self.assertLess(len(json.dumps(initial)), 4000)
        msg = initial["messages"][-1]
        first, group, last = msg["blocks"]
        self.assertEqual([first["text"], last["text"]], ["Before", "After"])
        self.assertEqual(group["items"], [])
        info = group["overview"]
        self.assertEqual(info["counts"], {"read": 74})
        target = {"sessionId": log.name, "messageId": msg["id"], "block": 1}
        query = {**target, "ref": info["ref"], "offset": 0}
        seen = []
        for offset in (0, 64):
            result = self.extract("codex", activityPage={**query, "offset": offset})
            self.assertEqual(set(result), {"ok", "sessionId", "activityPage"})
            page = result["activityPage"]
            self.assertEqual(page["offset"], offset)
            self.assertEqual(page["length"], 74)
            self.assertLessEqual(len(page["items"]), 64)
            seen.extend(page["items"])
        self.assertEqual(
            [it["title"] for it in seen], [f"read_file file {i}" for i in range(74)]
        )
        output_query = {
            **target,
            "ref": seen[45]["result"]["ref"],
            "item": 45,
            "offset": 0,
        }
        out = self.extract("codex", outputPage=output_query)
        self.assertTrue(out["outputPage"]["text"].startswith("step 45 "))
        for wrong in (
            {"ref": "old"},
            {"block": 0},
            {"messageId": "changed"},
            {"sessionId": "changed"},
            {"offset": -1},
            {"offset": True},
            {"offset": 33},
            {"offset": 96},
        ):
            with self.subTest(wrong=wrong):
                denied = self.extract("codex", activityPage={**query, **wrong})
                self.assertFalse(denied["ok"])
                self.assertNotIn("activityPage", denied)
        call(74)
        delta = self.extract(
            "codex", prevSessionId=log.name, prevRev=initial["rev"], allowDelta=True
        )
        self.assertTrue(delta["delta"])
        self.assertEqual(delta["keepBlocks"], 3)
        self.assertEqual(
            delta["messages"][0]["blocks"][0]["items"][0]["title"], "read_file file 74"
        )
        self.assertTrue(self.extract("codex", activityPage=query)["ok"])
        write(
            "message",
            role="user",
            content=[{"type": "input_text", "text": "Continue"}],
        )
        prose("Ready")
        completed = self.extract("codex")
        self.assertEqual(completed["messages"], self.extract("codex")["messages"])
        self.assertNotIn("packed", json.dumps(completed))
        self.assertLess(
            len(json.dumps(completed, ensure_ascii=False).encode("utf-8")), 7000
        )
        checkpoint = next((self.home / ".herdr-agent-chat-state").glob("chk-*.json"))
        saved = json.loads(checkpoint.read_text())
        completed_group = saved["turns"][1]["blocks"][1]
        self.assertEqual(completed_group["overview"], info)
        self.assertNotIn("packed", saved["window"][1]["blocks"][1])
        self.assertEqual(completed_group["items"], [])
        self.assertLess(checkpoint.stat().st_size, 50000)
        self.assertNotIn("_offsets", json.dumps(completed))
        offsets = saved["turns"][1]["_offsets"]
        with log.open("rb") as stream:
            stream.seek(offsets[output_query["ref"]])
            self.assertEqual(json.loads(stream.readline())["payload"]["call_id"], "45")
        self.assertEqual(self.extract("codex", outputPage=output_query), out)
        self.assertFalse(
            self.extract("codex", outputPage={**output_query, "item": 46})["ok"]
        )
        offsets[output_query["ref"]] = offsets[seen[46]["result"]["ref"]]
        checkpoint.write_text(json.dumps(saved))
        self.assertEqual(self.extract("codex", outputPage=output_query), out)
        for corrupt in (False, True):
            if corrupt:
                completed_group["packed"] = "corrupt"
                checkpoint.write_text(json.dumps(saved))
            result = self.extract("codex", activityPage={**query, "offset": 64})
            self.assertEqual(result["activityPage"]["items"], seen[64:])
        log.write_bytes(log.read_bytes().replace(b"step 45 ", b"step XX "))
        self.assertFalse(self.extract("codex", outputPage=output_query)["ok"])
        self.assertFalse(self.extract("codex", activityPage=query)["ok"])
        refreshed = self.extract("codex")
        self.assertNotEqual(
            refreshed["messages"][1]["blocks"][1]["overview"]["ref"], info["ref"]
        )

    def test_history_continuations_are_limited_to_private_reply_files(self):
        state = self.home / ".herdr-agent-chat-state"
        state.mkdir(mode=0o700)
        other = state / "chk-example.json"
        other.write_bytes(b"private")
        reply = state / "reply-example.part"
        reply.write_bytes(b"snapshot")
        reply.chmod(0o600)
        for args in [
            {"readReply": other.name},
            {"readReply": "../reply-example.part"},
            {"readReply": reply.name, "offset": -1},
            {"readReply": reply.name, "offset": True},
        ]:
            with (
                self.subTest(args=args),
                self.assertRaises(subprocess.CalledProcessError),
            ):
                self.extract("pi", **args)
        if os.name == "posix":
            link = state / "reply-link.part"
            link.symlink_to(reply)
            with self.assertRaises(subprocess.CalledProcessError):
                self.extract("pi", readReply=link.name, offset=1)
            reply.chmod(0o644)
            with self.assertRaises(subprocess.CalledProcessError):
                self.extract("pi", readReply=reply.name, offset=1)
        self.assertEqual(other.read_bytes(), b"private")
        self.assertEqual(reply.read_bytes(), b"snapshot")

    def test_feed_yields_an_oversized_utf8_update_to_the_history_reader(self):
        answer = "花🌸" * 155000
        log = self.pi_file(
            "feed.jsonl",
            [
                {"type": "message", "message": {"role": role, "content": body}}
                for role, body in [("user", "確認"), ("assistant", answer)]
            ],
        )
        args = {
            "piSessionArgs": ["--session", str(log)],
            "watch": {"paths": [str(log)], "sig": None, "timeoutMs": 0},
        }
        end = self.extract(
            "pi", **args, feed={"key": "0123abcd", "id": "large", "seconds": 1}
        )
        self.assertTrue(end.get("needsRead"), end)
        self.assertFalse(
            list((self.home / ".herdr-agent-chat-state").glob("feed-0123abcd.*"))
        )
        direct = self.extract("pi", **args, pageReply=True)
        self.assertEqual(direct["sessionId"], log.name)
        self.assertEqual(direct["messages"][-1]["blocks"][-1]["text"], answer)

    def test_feed_publishes_each_change_once_and_yields_to_a_successor(self):
        uid = str(uuid4())
        sessions = self.home / ".claude/sessions"
        sessions.mkdir(parents=True)
        pid = self.target_process()
        (sessions / f"{pid}.json").write_text(
            json.dumps({"sessionId": uid, "pid": pid})
        )
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        log = folder / f"{uid}.jsonl"

        def say(role: str, text: str) -> str:
            message = (
                {"content": text}
                if role == "user"
                else {"model": "m", "content": [{"type": "text", "text": text}]}
            )
            return json.dumps({"type": role, "message": message}) + "\n"

        log.write_text(say("user", "First") + say("assistant", "One."))
        first = self.extract(
            "claude", pid=pid, watch={"paths": [str(log)], "sig": None, "timeoutMs": 0}
        )
        state = Path(first["stateDir"])
        self.assertEqual(state, self.home / ".herdr-agent-chat-state")
        abandoned = state / "reply-abandoned.part"
        pending = state / "reply-pending.part"
        abandoned.touch()
        os.utime(abandoned, (1, 1))
        pending.touch()
        req = {
            "agent": "claude",
            "cwd": "/repo",
            "pid": pid,
            "prevRev": first["rev"],
            "prevSessionId": uid,
            "prevSessionPath": str(log),
            "allowDelta": True,
            "watch": {
                "paths": first["watchPaths"],
                "sig": first["watchSig"],
                "timeoutMs": 0,
            },
            "feed": {"key": "0123abcd", "id": "one", "seconds": 20},
        }
        feed = subprocess.Popen(
            [sys.executable, str(self.helper), json.dumps(req)],
            stdout=subprocess.PIPE,
            env={**os.environ, "HOME": str(self.home), "PYTHONUTF8": "1"},
            encoding="utf-8",
        )
        self.addCleanup(feed.wait)
        self.addCleanup(lambda: feed.poll() is None and feed.kill())
        base = state / "feed-0123abcd"

        def head():
            try:
                return json.loads((base.parent / (base.name + ".head")).read_text())
            except (OSError, ValueError):
                return None

        deadline = time.monotonic() + 10
        while (
            base.parent / (base.name + ".owner")
        ).exists() is False and time.monotonic() < deadline:
            time.sleep(0.02)
        time.sleep(0.2)
        self.assertIsNone(head(), "an unchanged transcript publishes nothing")
        with log.open("a") as stream:
            stream.write(say("user", "Second") + say("assistant", "Two."))
        second_size = log.stat().st_size
        while not head() and time.monotonic() < deadline:
            time.sleep(0.02)
        published = head()
        self.assertFalse(abandoned.exists())
        self.assertTrue(pending.exists())
        entries = json.loads((base.parent / (base.name + ".log")).read_text())[
            "entries"
        ]
        self.assertEqual((published["id"], published["seq"]), ("one", 1))
        self.assertEqual(published["entries"], entries, "a small log rides in the head")
        self.assertEqual([e["seq"] for e in entries], [1])
        self.assertEqual(entries[0]["prevRev"], first["rev"])
        self.assertEqual(
            [
                m["text"]
                for m in entries[0]["result"]["messages"]
                if m["role"] == "user"
            ][-1:],
            ["Second"],
        )

        # A successor takes the files over; this feed exits without writing or deleting them.
        successor = state / "new-owner"
        successor.write_text("two")
        successor.replace(base.parent / (base.name + ".owner"))
        self.assertIn('"feedEnded": true', feed.communicate(timeout=3)[0])
        self.assertEqual(head(), published)
        self.assertEqual((base.parent / (base.name + ".owner")).read_text(), "two")
        # The feed keeps checkpoints in memory and writes them back when it ends.
        offsets = [
            json.loads(p.read_text()).get("offset", 0) for p in state.glob("chk-*.json")
        ]
        self.assertGreaterEqual(max(offsets, default=0), second_size)

    def test_copilot_status_line_belongs_to_the_profile_even_before_the_first_turn(
        self,
    ):
        profile = self.home / "profile"
        profile.mkdir()
        options = {"copilotConfigDir": str(profile)}
        command = {"command": "printf PrivateStatusCommand"}
        for status, footer, shown in [
            (command, {}, True),
            (dict(command, type="command"), {"showCustom": True}, True),
            (dict(command, type="other"), {}, False),
            (command, {"showCustom": False}, False),
            ({"command": ""}, {}, False),
            (None, None, False),
        ]:
            (profile / "settings.json").write_text(
                json.dumps({"statusLine": status, "footer": footer})
            )
            result = self.extract("copilot", **options)
            self.assertTrue(result["noSession"])
            self.assertEqual(result["copilotStatusLine"], shown)
            self.assertNotIn("PrivateStatusCommand", json.dumps(result))
        self.assertNotIn(
            "copilotStatusLine",
            self.extract("copilot", **options, copilotRemote=True),
        )

    def copilot_log(self, sid, events, cwd="/repo", profile=None):
        root = (profile or self.home / ".copilot") / "session-state" / sid
        root.mkdir(parents=True, exist_ok=True)
        rows = [
            (
                "session.start",
                {"sessionId": sid, "context": {"cwd": cwd}, "selectedModel": "initial"},
            )
        ] + events
        with (root / "events.jsonl").open("w", encoding="utf8") as f:
            for i, (kind, data, *extra) in enumerate(rows):
                f.write(
                    json.dumps(
                        {
                            "id": str(i),
                            "type": kind,
                            "data": data,
                            **(extra[0] if extra else {}),
                        }
                    )
                    + "\n"
                )
        return root

    def test_copilot_pid_lock_wins_and_missing_live_history_does_not_show_a_sibling(
        self,
    ):
        # Without procfs the extractor can only discover the default profile.
        profile = self.home / (
            "private-profile" if Path("/proc/self/environ").exists() else ".copilot"
        )
        pid = self.target_process(COPILOT_HOME=str(profile))
        a, b, c = [str(uuid4()) for _ in range(3)]
        first = self.copilot_log(
            a,
            [("user.message", {"content": "Started here in a different terminal"})],
            profile=profile,
        )
        second = self.copilot_log(
            b,
            [("user.message", {"content": "This terminal owns this exact session"})],
            cwd="/elsewhere",
            profile=profile,
        )
        opts = {
            "pid": pid,
            "launchSessionId": a,
            "fingerprint": ["Started here in a different terminal"],
        }
        lock = second / f"inuse.{pid}.lock"
        lock.write_text(str(pid))
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], b)
        second.joinpath("events.jsonl").unlink()
        self.assertTrue(self.extract("copilot", **opts)["noSession"])
        lock.unlink()
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], a)
        self.assertTrue(self.extract("copilot", pid=pid)["noSession"])
        self.assertTrue(
            self.extract("copilot", **opts, copilotRemote=True)["noSession"]
        )
        other = self.copilot_log(
            c,
            [("user.message", {"content": "Started here in a different terminal"})],
            profile=profile,
        )
        self.assertTrue(self.extract("copilot", **opts)["noSession"])
        self.assertEqual(
            self.extract("copilot", pid=pid, launchSessionId=a)["sessionId"], a
        )
        self.assertTrue(
            self.extract("copilot", pid=pid, launchSessionId=a, lastResolvedSession=c)[
                "noSession"
            ]
        )
        self.assertTrue(
            self.extract(
                "copilot", pid=pid, launchSessionId=a, resetAt=1, clearedSessions=[a]
            )["noSession"]
        )
        (first / f"inuse.{pid}.lock").write_text("different")
        self.assertTrue(self.extract("copilot", pid=pid)["noSession"])
        (other / f"inuse.{pid}.lock").write_text(str(pid))
        os.utime(other / f"inuse.{pid}.lock", (1, 1))
        self.assertTrue(self.extract("copilot", pid=pid, createdMs=60000)["noSession"])

    def test_copilot_local_shell_has_its_own_turn_and_exit_status(self):
        sid = str(uuid4())
        call = {
            "toolCallId": "local",
            "toolName": "local_shell",
            "arguments": {"command": "printf hello; false"},
        }
        session = self.copilot_log(
            sid,
            [
                ("user.message", {"content": "earlier"}),
                ("assistant.message", {"content": "previous answer"}),
                ("tool.user_requested", call),
            ],
        )
        first = self.extract("copilot", launchSessionId=sid)
        messages = first["messages"]
        self.assertEqual([row["role"] for row in messages], ["user", "assistant"] * 2)
        self.assertEqual(messages[2]["text"], "!printf hello; false")
        self.assertEqual(len(set(row["id"] for row in messages)), len(messages))
        item = messages[3]["blocks"][0]["items"][0]
        self.assertEqual(item["result"]["status"], "running")
        with (session / "events.jsonl").open("a") as f:
            for data in (
                {
                    "toolCallId": "local",
                    "isUserRequested": True,
                    "success": False,
                    "shellExecution": {"exitCode": 1},
                    "error": {"message": "hello"},
                },
                {**call, "toolCallId": "second", "arguments": {"command": "true"}},
                {
                    "toolCallId": "second",
                    "isUserRequested": True,
                    "success": True,
                    "shellExecution": {"exitCode": 0},
                    "result": {"content": ""},
                },
            ):
                kind = (
                    "tool.user_requested"
                    if "toolName" in data
                    else "tool.execution_complete"
                )
                f.write(json.dumps({"type": kind, "data": data}) + "\n")
        rows = self.extract("copilot", launchSessionId=sid)["messages"]
        self.assertEqual(rows[:3], messages[:3])
        failed = rows[3]["blocks"][0]["items"][0]
        self.assertEqual(failed["title"], "Shell command · exit 1")
        self.assertEqual(failed["result"], {"status": "failed", "text": "hello"})
        self.assertEqual(rows[4]["text"], "!true")
        self.assertEqual(
            rows[5]["blocks"][0]["items"][0]["result"]["status"], "completed"
        )

    def test_copilot_matches_only_a_visible_pending_shell_in_owned_sessions(self):
        pid = self.target_process()
        a, b, c = [str(uuid4()) for _ in range(3)]
        command = "printf 'QA-確認' > /tmp/first file.txt"
        options = {
            "pid": pid,
            "copilotCommand": ["printf 'QA-", "確認' >", "/tmp/fir", "st file.txt"],
        }

        def request(sid, text=command):
            return (
                "permission.requested",
                {
                    "requestId": "key",
                    "ownerSessionId": sid,
                    "permissionRequest": {"kind": "shell", "fullCommandText": text},
                },
            )

        def owned(sid, events, cwd="/repo"):
            root = self.copilot_log(sid, events, cwd)
            (root / f"inuse.{pid}.lock").write_text(str(pid))

        owned(a, [request(a), ("permission.completed", {"requestId": "key"})])
        owned(b, [("user.message", {"content": "first"}), request(b)])
        self.copilot_log(c, [request(c)])
        self.assertEqual(self.extract("copilot", **options)["sessionId"], b)
        self.assertTrue(
            self.extract("copilot", **options, resetAt=1, clearedSessions=[b])[
                "noSession"
            ]
        )
        owned(a, [request(a)])
        self.assertTrue(self.extract("copilot", **options)["noSession"])
        owned(b, [request(b)], cwd="/other")
        self.assertEqual(self.extract("copilot", **options)["sessionId"], a)
        for event in [
            request(b),
            request(a, command + " more"),
            request(a, command.replace("first file", "firstfile")),
            (*request(a), {"agentId": "other"}),
        ]:
            owned(a, [event])
            self.assertTrue(self.extract("copilot", **options)["noSession"])

    def test_copilot_wrapped_turn_also_needs_a_unique_live_title(self):
        pid = self.target_process()
        a, b, c = [str(uuid4()) for _ in range(3)]
        rows = [
            ("user.message", {"content": "確認して🌸 first file.txt"}),
            ("assistant.message", {"content": "了解"}),
        ]
        for sid in (a, b, c):
            path = self.copilot_log(sid, rows)
            if sid != c:
                (path / f"inuse.{pid}.lock").write_text(str(pid))
        title = "表示名 🌱\n\n  次の行"
        req = dict(
            pid=pid,
            visibleTurn={"prompt": "確認して🌸 first\nfile.\ntxt"},
            copilotTitle="表示名 🌱 次の行",
        )
        self.assertTrue(self.extract("copilot", **req)["noSession"])
        with closing(sqlite3.connect(self.home / ".copilot/session-store.db")) as con:
            con.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, summary TEXT)")
            con.executemany(
                "INSERT INTO sessions VALUES (?, ?)",
                [(a, "other"), (b, title), (c, title)],
            )
            con.commit()
            self.assertEqual(self.extract("copilot", **req)["sessionId"], b)
            for change in [
                {"visibleTurn": None},
                {"visibleTurn": {"prompt": "確認して🌸 firstfile.txt"}},
                {
                    "visibleTurn": {
                        "prompt": rows[0][1]["content"],
                        "reply": "different",
                    }
                },
                {"copilotTitle": "表示名"},
                {"resetAt": 1, "clearedSessions": [b]},
                {"cwd": "/elsewhere"},
            ]:
                self.assertTrue(
                    self.extract("copilot", **{**req, **change})["noSession"], change
                )
            con.execute("UPDATE sessions SET summary=? WHERE id=?", (title, a))
            con.commit()
            self.assertTrue(self.extract("copilot", **req)["noSession"])
            self.assertTrue(
                self.extract("copilot", **dict(req, copilotTitle="other"))["noSession"]
            )

    def test_copilot_multiple_locked_sessions_need_visible_root_messages(self):
        pid = self.target_process()
        a, b, c = [str(uuid4()) for _ in range(3)]
        question = "A new Japanese question 🌸"
        answer = "A response in this tab"
        other = "An unrelated response in another terminal"
        common = "The same full text shown by both conversations"
        events = [
            ("user.message", {"content": question}),
            ("assistant.message", {"content": answer}),
        ]
        first = self.copilot_log(
            a,
            [
                ("user.message", {"content": common}),
                ("assistant.message", {"content": answer}, {"agentId": "child"}),
            ],
        )
        second = self.copilot_log(b, [("user.message", {"content": common}), *events])
        self.copilot_log(c, [*events, ("assistant.message", {"content": other})])
        for folder in (first, second):
            (folder / f"inuse.{pid}.lock").write_text(str(pid))
        for samples in ([], [common], [other], [answer], [question]):
            self.assertTrue(
                self.extract(
                    "copilot", pid=pid, fingerprint=samples, launchSessionId=a
                )["noSession"]
            )
        opts = {"pid": pid, "fingerprint": [answer, question], "lastResolvedSession": a}
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], b)
        self.assertTrue(
            self.extract("copilot", **opts, resetAt=1, clearedSessions=[b])["noSession"]
        )
        second.joinpath("events.jsonl").unlink()
        self.assertTrue(self.extract("copilot", **opts)["noSession"])

    def test_copilot_short_visible_prompt_requires_a_matching_root_reply(self):
        pid = self.target_process()
        first, second, third = [str(uuid4()) for _ in range(3)]
        prompt = "修正して"
        answer = "A short response"
        for sid, text in [(first, "First response"), (second, answer)]:
            folder = self.copilot_log(
                sid,
                [
                    ("user.message", {"content": prompt}),
                    ("assistant.message", {"content": text}),
                ],
            )
            (folder / f"inuse.{pid}.lock").write_text(str(pid))
        opts = dict(pid=pid, visibleTurn=dict(prompt=prompt), fingerprint=[answer])
        self.assertTrue(
            self.extract("copilot", **{**opts, "visibleTurn": dict(prompt="別の質問")})[
                "noSession"
            ]
        )
        self.assertTrue(
            self.extract("copilot", **{**opts, "fingerprint": []})["noSession"]
        )
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], second)
        other = self.copilot_log(
            third,
            [
                ("user.message", {"content": prompt}),
                ("assistant.message", {"content": answer}),
            ],
        )
        (other / f"inuse.{pid}.lock").write_text(str(pid))
        self.assertTrue(self.extract("copilot", **opts)["noSession"])

    def test_copilot_uses_a_unique_short_final_pair_only_among_locked_sessions(self):
        pid = self.target_process()
        a, b, c = [str(uuid4()) for _ in range(3)]
        pair = [
            ("user.message", {"content": "はい"}),
            ("assistant.message", {"content": "了解"}),
        ]
        self.copilot_log(c, pair)
        opts = dict(pid=pid, visibleTurn=dict(prompt="はい", reply="了解"))
        self.assertTrue(self.extract("copilot", **opts)["noSession"])
        for sid, events in [
            (
                a,
                [
                    *pair,
                    pair[0],
                    ("assistant.message", {"content": "了解です"}),
                    ("assistant.message", {"content": "了解"}, {"agentId": "child"}),
                ],
            ),
            (b, pair),
        ]:
            root = self.copilot_log(sid, events)
            (root / f"inuse.{pid}.lock").write_text(str(pid))
        self.assertEqual(self.extract("copilot", **opts)["sessionId"], b)
        self.assertTrue(
            self.extract("copilot", **opts, clearedSessions=[b], resetAt=1)["noSession"]
        )
        self.copilot_log(a, pair)
        self.assertTrue(self.extract("copilot", **opts)["noSession"])

    def test_copilot_submitted_root_tasks_keep_each_turn_and_identify_their_own_history(
        self,
    ):
        sid = str(uuid4())
        prompts = [
            "First actual user submission in this test workspace",
            "Another direct submission with a distinct task ID",
        ]
        events = []
        for n, prompt in enumerate(prompts):
            data = {
                "content": prompt,
                "hasSubmittedTask": True,
                "delivery": "idle",
                "messageId": str(uuid4()),
                "interactionId": str(uuid4()),
                "turnId": str(n),
                "parentAgentTaskId": str(uuid4()),
            }
            events += [
                ("user.message", data),
                (
                    "user.message",
                    {**data, "content": "Nested task"},
                    {"agentId": "child"},
                ),
                ("assistant.message", {"content": f"Answer {n}"}),
            ]
        self.copilot_log(sid, events)
        self.copilot_log(
            str(uuid4()), [("user.message", {"content": "Other project tab"})]
        )
        report = self.extract("copilot", fingerprint=[prompts[0]])
        self.assertEqual(report["sessionId"], sid)
        self.assertEqual(
            [t["role"] for t in report["messages"]],
            ["user", "assistant", "user", "assistant"],
        )
        self.assertEqual(
            [t["text"] for t in report["messages"] if t["role"] == "user"], prompts
        )

    def test_copilot_restores_a_long_paste_only_from_the_submitting_session(self):
        sid = str(uuid4())
        session = self.copilot_log(sid, [])
        folder = session / "files"
        folder.mkdir()
        payload = ("A line of 日本語 🌼\n" * 400) + "Last line"
        raw = payload.encode()
        destination = folder / "paste-1797492042651.txt"
        destination.write_bytes(raw)
        marker = f'<pasted_content file="{destination}" size="{len(raw) / 1024:.1f} KB" lines="401" />'
        self.copilot_log(
            sid,
            [
                ("user.message", {"content": marker, "hasSubmittedTask": True}),
                ("assistant.message", {"content": "Read the attachment"}),
                ("user.message", {"content": "Example " + marker}),
                ("assistant.message", {"content": marker}),
            ],
        )
        rows = self.extract("copilot", selectedSessionId=sid)["messages"]
        self.assertEqual(rows[0]["text"], payload)
        self.assertEqual(rows[2]["text"], "Example " + marker)
        self.assertIn(marker, str(rows[3]))

    def test_copilot_paste_tags_cannot_read_arbitrary_paths_or_follow_links(self):
        sid = str(uuid4())
        folder = self.copilot_log(sid, []) / "files"
        folder.mkdir()
        other = self.home / "paste-1797492042651.txt"
        other.write_bytes(b"X" * 4096)
        link = folder / other.name
        link.symlink_to(other)
        hard = folder / "paste-1797492042652.txt"
        os.link(other, hard)
        ordinary = folder / "notes.txt"
        ordinary.write_bytes(other.read_bytes())
        files = [link, hard, ordinary, other, folder / "paste-1797492042653.txt"]
        markers = [
            f'<pasted_content file="{path}" size="4.0 KB" lines="1" />'
            for path in files
        ]
        self.copilot_log(
            sid,
            [
                ("user.message", {"content": marker, "hasSubmittedTask": True})
                for marker in markers
            ],
        )
        rows = self.extract("copilot", selectedSessionId=sid)["messages"]
        self.assertEqual([r["text"] for r in rows], markers)

    def test_only_explicit_tool_denials_are_rejected_in_copilot_and_grok(self):
        sid = str(uuid4())
        pilot: list[tuple[str, dict[str, object]]] = [
            ("user.message", {"content": "Write"})
        ]
        grok: list[tuple[str, dict[str, object]]] = [
            ("user_message_chunk", {"content": {"type": "text", "text": "Write"}})
        ]
        for call, rejected in (("one", True), ("two", False)):
            text = "User rejected the execution"
            pilot += [
                ("tool.execution_start", {"toolCallId": call, "toolName": "bash"}),
                (
                    "tool.execution_complete",
                    {
                        "toolCallId": call,
                        "success": False,
                        "error": {
                            "message": text,
                            "code": "rejected" if rejected else "permission_denied",
                        },
                    },
                ),
            ]
            grok += [
                ("tool_call", {"toolCallId": call, "title": "Test write"}),
                (
                    "tool_call_update",
                    {
                        "toolCallId": call,
                        "status": "failed",
                        "content": [
                            {
                                "type": "content",
                                "content": {"type": "text", "text": text},
                            }
                        ],
                        "_meta": {"toolNotRun": "rejected"} if rejected else {},
                    },
                ),
            ]
        self.copilot_log(sid, pilot)
        self.grok_session(sid, grok)
        for name in ("copilot", "grok"):
            with self.subTest(agent=name):
                result = self.extract(name, launchSessionId=sid)
                items = result["messages"][-1]["blocks"][0]["items"]
                self.assertEqual(
                    [item["result"]["status"] for item in items], ["rejected", "failed"]
                )
                self.assertEqual(
                    items[0]["result"]["text"], "User rejected the execution"
                )

    def test_copilot_queue_keeps_its_delivery_kind_and_original_message(self):
        sid = str(uuid4())
        text = "続けて\n\n続けて"
        self.copilot_log(
            sid,
            [
                ("user.message", {"content": text, "delivery": "idle"}),
                ("user.message", {"content": text, "delivery": "queued"}),
            ],
        )
        rows = self.extract("copilot", launchSessionId=sid)["messages"]
        self.assertEqual([row["text"] for row in rows], [text, text])
        self.assertNotIn("queued", rows[0])
        self.assertTrue(rows[1]["queued"])

    def test_invalid_copilot_tool_events_leave_the_rest_of_a_command_visible(self):
        for requests, result_id in ((True, "missing"), ([], {}), ([{}], [])):
            with self.subTest(requests=requests, result_id=result_id):
                sid = str(uuid4())
                self.copilot_log(
                    sid,
                    [
                        ("user.message", {"content": "/review local"}),
                        (
                            "assistant.message",
                            {"toolRequests": requests, "content": "Starting"},
                        ),
                        (
                            "tool.execution_complete",
                            {
                                "toolCallId": result_id,
                                "result": {"content": "unrelated output"},
                            },
                        ),
                        ("assistant.message", {"content": "Completed"}),
                    ],
                )
                rows = self.extract("copilot", launchSessionId=sid)["messages"]
                self.assertEqual(rows[0]["text"], "/review local")
                self.assertEqual(
                    rows[-1]["blocks"],
                    [{"kind": "markdown", "text": "Starting\n\nCompleted"}],
                )
                self.assertNotIn("unrelated output", str(rows))

    def test_copilot_persisted_root_events_tool_results_and_pagination(self):
        sid = str(uuid4())
        raw = "  Read this image and change the formula\n"
        private = "PRIVATE-ATTACHMENT-OR-INJECTED-PAYLOAD"
        args = {"path": "sum.c", "old_str": "a - b", "new_str": "a + b"}
        root = self.copilot_log(
            sid,
            [
                (
                    "user.message",
                    {
                        "content": raw,
                        "attachments": [{"type": "blob", "data": private}],
                        "transformedContent": private,
                    },
                ),
                ("user.message", {"content": private, "source": "skill-review"}),
                ("user.message", {"content": private, "parentAgentTaskId": "child"}),
                (
                    "assistant.message",
                    {"content": private, "model": "child"},
                    {"agentId": "child"},
                ),
                ("assistant.message", {"content": private, "parentToolCallId": "task"}),
                ("assistant.message_delta", {"deltaContent": "uncommitted text"}),
                ("session.model_change", {"newModel": "active-model"}),
                (
                    "assistant.message",
                    {
                        "content": "Checking.",
                        "model": "active-model",
                        "reasoningOpaque": private,
                        "toolRequests": [
                            {"toolCallId": "edit-id", "name": "edit", "arguments": args}
                        ],
                    },
                ),
                (
                    "tool.execution_start",
                    {"toolCallId": "edit-id", "toolName": "edit", "arguments": args},
                ),
                (
                    "tool.execution_complete",
                    {
                        "toolCallId": "edit-id",
                        "success": False,
                        "error": {"message": "No match"},
                    },
                ),
                (
                    "tool.execution_start",
                    {
                        "toolCallId": "read-id",
                        "toolName": "view",
                        "arguments": {"path": "sum.c"},
                    },
                ),
                (
                    "tool.execution_complete",
                    {
                        "toolCallId": "read-id",
                        "success": True,
                        "result": {
                            "contents": [
                                {"type": "image", "data": private},
                                {"type": "text", "text": "new source"},
                            ]
                        },
                    },
                ),
                ("session.error", {"message": "Temporarily unavailable"}),
                ("abort", {"reason": "stopped"}),
                (
                    "session.compaction_complete",
                    {"success": True, "summaryContent": "Kept the formula"},
                ),
                ("assistant.message", {"content": "Done."}),
                ("session.usage_info", {"currentTokens": 1200, "tokenLimit": 64000}),
            ],
            profile=self.home / "profile",
        )
        with (root / "events.jsonl").open("a") as f:
            f.write('{"unfinished":')
        opts = {
            "launchSessionId": sid,
            "copilotConfigDir": "profile",
            "copilotLaunchCwd": str(self.home),
        }
        full = self.extract("copilot", **opts)
        self.assertEqual(
            (full["model"], full["context"]), ("active-model", "1,200 / 64,000 tokens")
        )
        self.assertEqual(
            [(m["role"], m["id"]) for m in full["messages"]],
            [("user", "1"), ("assistant", "8")],
        )
        self.assertEqual(full["messages"][0]["text"], raw)
        self.assertEqual(full["messages"][0]["attachments"], 1)
        self.assertNotIn(private, json.dumps(full))
        self.assertNotIn("uncommitted", json.dumps(full))
        blocks = full["messages"][1]["blocks"]
        self.assertEqual(
            (blocks[0]["text"], blocks[-1]["text"]), ("Checking.", "Done.")
        )
        edit, read, error, abort, compact = blocks[1]["items"]
        self.assertEqual(
            (edit["patch"]["file"], edit["result"]),
            ("sum.c", {"status": "failed", "text": "No match"}),
        )
        self.assertEqual(
            (read["category"], read["result"]),
            ("read", {"status": "returned", "text": "new source"}),
        )
        self.assertEqual(
            (error["result"]["status"], abort["title"], compact["title"]),
            ("failed", "Turn interrupted", "Context compacted"),
        )
        page = self.extract("copilot", **opts, maxTurns=1, prevRev=full["rev"])
        self.assertTrue(page["hasEarlier"])
        self.assertEqual(
            (page["firstUser"]["text"], page["firstUser"]["attachments"]), (raw, 1)
        )
        self.assertTrue(
            self.extract("copilot", **opts, maxTurns=1, prevRev=page["rev"])[
                "unchanged"
            ]
        )

    def test_clipped_utf16_does_not_hide_an_entire_saved_conversation(self):
        sid = str(uuid4())
        self.rollout(sid, "日本語📝\ud83d - \udcfe / literal \\ud83d")
        result = self.extract("codex", launchSessionId=sid)
        self.assertTrue(result["ok"], result)
        self.assertEqual(
            result["messages"][0]["text"], "日本語📝� - � / literal \\ud83d"
        )

    def test_archive_pages_follow_provider_message_ids_and_revisions(self):
        texts = [f"Archive match {i}" for i in range(20)] + ["Newest visible request"]
        sid = str(uuid4())

        def write(path, rows):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(
                "".join(json.dumps(row) + "\n" for row in rows), encoding="utf8"
            )

        codex = self.rollout(sid, "placeholder")
        write(
            codex,
            [json.loads(codex.read_text().splitlines()[0])]
            + [
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": t}],
                    },
                }
                for t in texts
            ],
        )
        write(
            self.home / ".claude/projects/-repo" / (sid + ".jsonl"),
            [{"type": "user", "message": {"content": t}} for t in texts],
        )
        write(
            self.home
            / ".gemini/antigravity-cli/brain"
            / sid
            / ".system_generated/logs/transcript.jsonl",
            [
                {"type": "USER_INPUT", "source": "USER_EXPLICIT", "content": t}
                for t in texts
            ],
        )
        self.pi_file(
            "archive.jsonl",
            [
                {
                    "type": "message",
                    "id": str(i),
                    "parentId": str(i - 1) if i else None,
                    "message": {"role": "user", "content": t},
                }
                for i, t in enumerate(texts)
            ],
        )
        self.copilot_log(sid, [("user.message", {"content": t}) for t in texts])
        self.grok_session(
            sid,
            [
                (
                    "user_message_chunk",
                    {
                        "_meta": {"promptIndex": i},
                        "content": {"type": "text", "text": t},
                    },
                )
                for i, t in enumerate(texts)
            ],
        )
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        for v2 in (False, True):
            with closing(sqlite3.connect(folder / ("v2.db" if v2 else "v1.db"))) as db:
                if v2:
                    db.executescript("""CREATE TABLE session_v2 (id, title, directory, time_updated);
                        CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                        INSERT INTO session_v2 VALUES ('s','Chat','/repo',1);""")
                    db.executemany(
                        "INSERT INTO session_message VALUES (?,'s','user',?,?,?)",
                        [
                            (str(i), i, i, json.dumps({"text": t}))
                            for i, t in enumerate(texts)
                        ],
                    )
                else:
                    db.executescript("""CREATE TABLE session (id, title, directory, time_updated);
                        CREATE TABLE message (id, session_id, time_created, data);
                        CREATE TABLE part (id, message_id, time_created, data);
                        INSERT INTO session VALUES ('s','Chat','/repo',1);""")
                    for i, t in enumerate(texts):
                        db.execute(
                            "INSERT INTO message VALUES (?,'s',?,?)",
                            (str(i), i, '{"role":"user"}'),
                        )
                        db.execute(
                            "INSERT INTO part VALUES (?,?,?,?)",
                            (
                                str(i),
                                str(i),
                                i,
                                json.dumps({"type": "text", "text": t}),
                            ),
                        )
                db.commit()
        for agent, options in [
            ("claude", {}),
            ("codex", {}),
            ("antigravity", {"conversationHint": sid[:9]}),
            ("pi", {}),
            ("copilot", {"launchSessionId": sid}),
            ("grok", {"launchSessionId": sid}),
            ("opencode", {"env": {"OPENCODE_DB": "v1.db"}}),
            ("opencode", {"env": {"OPENCODE_DB": "v2.db"}}),
        ]:
            with self.subTest(agent=agent, options=options):
                latest = self.extract(agent, maxTurns=1, **options)
                self.assertTrue(latest["hasEarlier"])
                anchor = latest["messages"][0]["id"]
                self.assertEqual(latest["messages"][0]["text"], texts[-1])

                def search(
                    before,
                    query="ARCHIVE MATCH",
                    *,
                    agent=agent,
                    latest=latest,
                    options=options,
                    **opts,
                ):
                    return self.extract(
                        agent,
                        maxTurns=1,
                        prevRev=latest["rev"],
                        searchHistory={"query": query, "before": before},
                        **options,
                        **opts,
                    )

                first = search(anchor)
                self.assertEqual(
                    (first["rev"], first["sessionId"]),
                    (latest["rev"], latest["sessionId"]),
                )
                self.assertEqual(
                    [row["text"] for row in first["messages"]], texts[8:20]
                )
                self.assertTrue(first["hasEarlierMatches"])
                second = search(first["messages"][0]["id"])
                self.assertEqual([row["text"] for row in second["messages"]], texts[:8])
                self.assertFalse(second["hasEarlierMatches"])
                self.assertTrue(search("no-such-message")["searchChanged"])
                self.assertEqual(search(anchor, "unrelated phrase")["messages"], [])
                if agent == "pi":
                    redraw = self.extract(
                        agent,
                        maxTurns=1,
                        prevRev=latest["rev"],
                        piScreen=["newterminalfooterunrelatedtolog"],
                    )
                    self.assertTrue(redraw["unchanged"])
                    self.assertNotEqual(redraw["rev"], latest["rev"])
                    self.assertEqual(
                        search(anchor, piScreen=["newterminalfooterunrelatedtolog"])[
                            "rev"
                        ],
                        redraw["rev"],
                    )

    def grok_session(self, sid, updates, group="%2Frepo", parent=None):
        folder = self.home / ".grok/sessions" / group / sid
        folder.mkdir(parents=True)
        (folder / "summary.json").write_text(
            json.dumps(
                {
                    "info": {"id": sid, "cwd": "/repo"},
                    "generated_title": "Review",
                    "parent_session_id": parent,
                    "current_model_id": "grok-test",
                }
            )
        )
        with (folder / "updates.jsonl").open("w") as stream:
            for kind, data, *extra in updates:
                params = {
                    "sessionId": (extra[0] if extra else sid),
                    "update": {"sessionUpdate": kind, **data},
                }
                if extra and len(extra) > 1 and extra[1] == "legacy":
                    row = params
                else:
                    method = (
                        "_x.ai/session/update"
                        if kind in ("rewind_marker", "turn_completed", "retry_state")
                        else "session/update"
                    )
                    row = {
                        "method": method,
                        "params": params,
                        "timestamp": "2026-01-02T00:00:00Z",
                    }
                stream.write(json.dumps(row) + "\n")
        return folder

    def test_grok_launcher_follows_only_a_single_native_child_through_bubblewrap(self):
        proc = self.home / "proc"
        self.helper.write_text(
            EXTRACTOR.replace('Path("/proc")', f"Path({str(proc)!r})"),
            encoding="utf-8",
        )
        sid, other = str(uuid4()), str(uuid4())
        for session in (sid, other):
            self.grok_session(
                session,
                [
                    (
                        "user_message_chunk",
                        {"content": {"type": "text", "text": "hello"}},
                    )
                ],
            )
        registry = self.home / ".grok/active_sessions.json"
        registry.write_text(
            json.dumps(
                [
                    {"pid": 113, "pid_start": 1234, "session_id": sid},
                    {"pid": 114, "pid_start": 3456, "session_id": other},
                ]
            )
        )

        def process(pid, name, children=(), start=1234):
            folder = proc / str(pid)
            task = folder / "task" / str(pid)
            task.mkdir(parents=True, exist_ok=True)
            (task / "children").write_text(" ".join(map(str, children)))
            (folder / "stat").write_text(f"{pid} ({name}) S " + "0 " * 18 + str(start))
            (folder / "exe").unlink(missing_ok=True)
            (folder / "exe").symlink_to("/opt/" + name)

        process(111, "node", [113])
        process(113, "grok-1.0.112")
        process(114, "grok", start=3456)
        self.assertEqual(self.extract("grok", pid=111)["sessionId"], sid)
        process(111, "node", [112])
        process(112, "bwrap", [113])
        self.assertEqual(self.extract("grok", pid=111)["sessionId"], sid)
        for name, children in (("bash", [113]), ("bwrap", [113, 114]), ("bwrap", [])):
            process(112, name, children)
            self.assertTrue(self.extract("grok", pid=111)["noSession"])
        process(112, "bwrap", [113])
        process(113, "grok-helper")
        self.assertTrue(self.extract("grok", pid=111)["noSession"])
        process(113, "grok-1.0.112", start=1235)
        self.assertTrue(self.extract("grok", pid=111)["noSession"])

    def test_grok_windows_registry_preserves_fractional_open_time_and_ownership(self):
        sid = str(uuid4())
        self.grok_session(
            sid, [("user_message_chunk", {"content": {"type": "text", "text": "質問"}})]
        )
        pid = 999999991
        registry = self.home / ".grok" / "active_sessions.json"
        base = {"session_id": sid, "cwd": "/repo", "pid": pid}
        for stamp, matched in [
            ("2026-12-17T20:15:20.967900200Z", True),
            ("2026-12-17T20:15:20.967900Z", True),
            ("2026-12-18T05:15:20.968+09:00", True),
            ("2026-12-17T20:15:20.97Z", True),
            ("2026-12-17T20:15:20.966999900Z", False),
            ("2026-12-17T20:15:20.brokenZ", False),
        ]:
            registry.write_text(json.dumps([{**base, "opened_at": stamp}]))
            result = self.extract("grok", pid=pid, createdMs=1797538525967)
            self.assertEqual(result.get("sessionId"), sid if matched else None, stamp)
            self.assertEqual(bool(result.get("noSession")), not matched, stamp)

    @unittest.skipUnless(
        Path("/proc/self/fd").is_dir(), "Linux process writer ownership"
    )
    def test_grok_registry_writer_and_shared_cwd_never_select_a_newer_sibling(self):
        a, b = str(uuid4()), str(uuid4())
        row = [
            (
                "user_message_chunk",
                {"content": {"type": "text", "text": "Common question in both tabs"}},
            )
        ]
        first = self.grok_session(a, row, group="long-path-hash")
        self.grok_session(b, row)
        (first.parent / ".cwd").write_text("/repo")
        self.assertTrue(
            self.extract("grok", fingerprint=["Common question in both tabs"])[
                "noSession"
            ]
        )
        self.assertEqual(self.extract("grok", launchSessionId=b)["sessionId"], b)
        self.assertTrue(
            self.extract("grok", launchSessionId=a, lastResolvedSession=b)["noSession"]
        )
        log = first / "events.jsonl"
        with log.open("w") as writer:
            pid = self.target_process(writer.fileno())
            self.assertEqual(
                self.extract("grok", pid=pid, launchSessionId=b)["sessionId"], a
            )
            self.assertTrue(
                self.extract("grok", pid=pid, resetAt=1, clearedSessions=[a])[
                    "noSession"
                ]
            )
            first.joinpath("updates.jsonl").unlink()
            self.assertTrue(
                self.extract("grok", pid=pid, launchSessionId=b)["noSession"]
            )
        pid = self.target_process()
        ticks = int(
            (Path("/proc") / str(pid) / "stat")
            .read_text()
            .rsplit(")", 1)[1]
            .split()[19]
        )
        registry = self.home / ".grok/active_sessions.json"
        owner = {"session_id": b, "cwd": "/repo", "pid": pid, "pid_start": ticks}
        registry.write_text(json.dumps([owner]))
        self.assertEqual(self.extract("grok", pid=pid)["sessionId"], b)
        self.assertTrue(self.extract("grok", pid=pid, conversationHint=a)["noSession"])
        registry.write_text(json.dumps([{**owner, "pid_start": ticks - 1}]))
        self.assertTrue(self.extract("grok", pid=pid)["noSession"])
        registry.write_text(json.dumps([owner, {**owner, "session_id": a}]))
        self.assertTrue(self.extract("grok", pid=pid)["noSession"])

    @unittest.skipUnless(
        Path("/proc/self/stat").is_file(), "Linux process registration"
    )
    def test_grok_multiple_owned_sessions_follow_the_visible_banner_and_root_text(self):
        a, b, c = [str(uuid4()) for _ in range(3)]
        pid = self.target_process()
        ticks = int(
            (Path("/proc") / str(pid) / "stat")
            .read_text()
            .rsplit(")", 1)[1]
            .split()[19]
        )
        common = "This answer is repeated in both histories"
        question = "A new question 🌸"
        answer = "A distinct answer 🍁"

        def chunk(role, text, index=None):
            fields = {"_meta": {"promptIndex": index}} if index is not None else {}
            return (
                role + "_message_chunk",
                {"content": {"type": "text", "text": text}, **fields},
            )

        self.grok_session(a, [chunk("user", common), chunk("user", "First question")])
        self.grok_session(
            b,
            [
                chunk("user", common, 0),
                chunk("user", question, 1),
                chunk("agent", answer),
            ],
        )
        self.grok_session(c, [chunk("user", question), chunk("agent", answer)])
        owner = {"cwd": "/repo", "pid": pid, "pid_start": ticks}
        (self.home / ".grok/active_sessions.json").write_text(
            json.dumps([{**owner, "session_id": sid} for sid in (a, b)])
        )
        self.assertEqual(
            self.extract("grok", pid=pid, conversationHint=b)["sessionId"], b
        )
        self.assertTrue(self.extract("grok", pid=pid, conversationHint=c)["noSession"])
        self.assertTrue(
            self.extract("grok", pid=pid, fingerprint=[common])["noSession"]
        )
        self.assertTrue(self.extract("grok", pid=pid, launchSessionId=a)["noSession"])
        opts = {"pid": pid, "fingerprint": [question, answer]}
        self.assertEqual(self.extract("grok", **opts)["sessionId"], b)
        self.assertTrue(
            self.extract("grok", **opts, resetAt=1, clearedSessions=[b])["noSession"]
        )
        partial = {"pid": pid, "fingerprint": [answer]}
        self.assertTrue(self.extract("grok", **partial)["noSession"])
        self.assertEqual(
            self.extract("grok", **partial, visibleTurn=dict(prompt=question))[
                "sessionId"
            ],
            b,
        )
        self.assertTrue(
            self.extract("grok", **partial, visibleTurn=dict(prompt="First question"))[
                "noSession"
            ]
        )
        d, e = str(uuid4()), str(uuid4())
        (self.home / ".grok/active_sessions.json").write_text(
            json.dumps([{**owner, "session_id": sid} for sid in (a, d, e)])
        )
        self.grok_session(
            d,
            [
                chunk("user", "はい"),
                chunk("agent", "A distinct "),
                chunk("agent", "answer 🍁"),
            ],
        )
        self.assertEqual(
            self.extract("grok", **partial, visibleTurn=dict(prompt="はい"))[
                "sessionId"
            ],
            d,
        )
        self.grok_session(e, [chunk("user", "はい"), chunk("agent", answer)])
        self.assertTrue(
            self.extract("grok", **partial, visibleTurn=dict(prompt="はい"))[
                "noSession"
            ]
        )
        f, g, h = [str(uuid4()) for _ in range(3)]
        (self.home / ".grok/active_sessions.json").write_text(
            json.dumps([{**owner, "session_id": sid} for sid in (a, d, f, g, h)])
        )
        tiny = dict(pid=pid, visibleTurn=dict(prompt="はい", reply="了解"))
        self.grok_session(
            f,
            [chunk("user", "はい"), chunk("agent", "了解"), chunk("user", "もう一度")],
        )
        self.assertTrue(self.extract("grok", **tiny)["noSession"])
        self.grok_session(
            g, [chunk("user", "はい"), chunk("agent", "了"), chunk("agent", "解")]
        )
        self.assertEqual(self.extract("grok", **tiny)["sessionId"], g)
        self.grok_session(h, [chunk("user", "はい"), chunk("agent", "了解")])
        self.assertTrue(self.extract("grok", **tiny)["noSession"])

    def test_grok_canonical_acp_chunks_rewind_activity_and_handoff(self):
        sid, parent, foreign = [str(uuid4()) for _ in range(3)]
        private = "not-for-the-transcript"

        def text(s):
            return {"type": "text", "text": s}

        folder = self.grok_session(
            sid,
            [
                (
                    "user_message_chunk",
                    {"_meta": {"promptIndex": 0}, "content": text("  First ")},
                    sid,
                    "legacy",
                ),
                (
                    "user_message_chunk",
                    {"_meta": {"promptIndex": 0}, "content": text("question\n")},
                ),
                (
                    "user_message_chunk",
                    {
                        "_meta": {"promptIndex": 0},
                        "content": {"type": "image", "data": private},
                    },
                ),
                ("agent_message_chunk", {"content": text("One")}),
                ("agent_message_chunk", {"content": text(" answer.")}),
                (
                    "user_message_chunk",
                    {"_meta": {"promptIndex": 1}, "content": text("Discarded")},
                ),
                ("agent_message_chunk", {"content": text("Discarded reply")}),
                ("rewind_marker", {"target_prompt_index": 1}),
                (
                    "user_message_chunk",
                    {
                        "_meta": {"promptIndex": 1},
                        "content": {
                            **text(private),
                            "_meta": {"displayText": "/review"},
                        },
                    },
                ),
                (
                    "user_message_chunk",
                    {"_meta": {"hostTurn": True}, "content": text(private)},
                ),
                ("agent_thought_chunk", {"content": text("Checking")}),
                ("agent_message_chunk", {"content": text(private)}, foreign),
                ("agent_message_chunk", {"content": text(private)}, parent),
                (
                    "tool_call",
                    {
                        "toolCallId": "x",
                        "title": "Edit source",
                        "rawInput": {"secret": private},
                    },
                ),
                (
                    "tool_call_update",
                    {
                        "toolCallId": "x",
                        "kind": "edit",
                        "status": "in_progress",
                        "content": [
                            {
                                "type": "diff",
                                "path": "file.py",
                                "oldText": "before",
                                "newText": "after",
                            }
                        ],
                    },
                ),
                (
                    "tool_call_update",
                    {
                        "toolCallId": "x",
                        "status": "failed",
                        "rawOutput": {"content": private},
                        "content": [
                            {
                                "type": "content",
                                "content": {"type": "image", "data": private},
                            },
                            {"type": "content", "content": text("Denied")},
                        ],
                    },
                ),
                (
                    "plan",
                    {
                        "entries": [
                            {
                                "content": "Review",
                                "status": "in_progress",
                                "priority": "high",
                            }
                        ]
                    },
                ),
                ("turn_completed", {"stop_reason": "rate_limit"}),
            ],
            parent=parent,
        )
        (folder / "chat_history.jsonl").write_text(private)
        with (folder / "updates.jsonl").open("a") as f:
            f.write('{"method":')
        data = self.extract("grok", launchSessionId=sid)
        self.assertEqual((data["title"], data["model"]), ("Review", "grok-test"))
        self.assertNotIn(private, json.dumps(data))
        self.assertNotIn("Discarded", json.dumps(data))
        first, response, second, reply = data["messages"]
        self.assertEqual(
            (first["text"], first["attachments"]), ("  First question\n", 1)
        )
        self.assertEqual(
            (response["blocks"][0]["text"], second["text"]), ("One answer.", "/review")
        )
        think, edit = reply["blocks"][0]["items"]
        self.assertEqual(
            (think["detail"], edit["category"], edit["patch"]["file"]),
            ("Checking", "edit", "file.py"),
        )
        self.assertEqual(edit["result"], {"text": "Denied", "status": "failed"})
        self.assertEqual(
            reply["blocks"][1]["steps"], [{"label": "Review", "status": "in_progress"}]
        )
        self.assertEqual(reply["blocks"][2]["items"][0]["detail"], "rate limit")
        page = self.extract("grok", launchSessionId=sid, maxTurns=1)
        self.assertTrue(page["hasEarlier"])
        self.assertEqual(page["firstUser"]["id"], first["id"])
        self.assertEqual(page["firstUser"]["attachments"], 1)
        self.assertTrue(
            self.extract("grok", launchSessionId=sid, maxTurns=1, prevRev=page["rev"])[
                "unchanged"
            ]
        )

    def test_explicit_launch_uuid_is_only_a_cold_start_fallback(self):
        a, b, missing = [str(uuid4()) for _ in range(3)]
        for agent in ("claude", "codex", "antigravity"):
            with self.subTest(agent=agent):
                for uid, msg in [
                    (a, "Selected at launch"),
                    (b, "Another native conversation"),
                ]:
                    if agent == "codex":
                        self.rollout(uid, msg)
                    elif agent == "claude":
                        folder = self.home / ".claude/projects/-repo"
                        folder.mkdir(exist_ok=True, parents=True)
                        (folder / (uid + ".jsonl")).write_text(
                            json.dumps({"type": "user", "message": {"content": msg}})
                            + "\n"
                        )
                    else:
                        folder = (
                            self.home
                            / ".gemini/antigravity-cli/brain"
                            / uid
                            / ".system_generated/logs"
                        )
                        folder.mkdir(parents=True)
                        (folder / "transcript.jsonl").write_text(
                            json.dumps(
                                {
                                    "type": "USER_INPUT",
                                    "source": "USER_EXPLICIT",
                                    "content": msg,
                                }
                            )
                            + "\n"
                        )
                opts = {"launchSessionId": a, "isResumed": True}
                launch = self.extract(agent, **opts)
                self.assertEqual(launch["messages"][0]["text"], "Selected at launch")
                self.assertTrue(
                    self.extract(agent, launchSessionId=missing, isResumed=True)[
                        "noSession"
                    ]
                )
                switched = self.extract(
                    agent, fingerprint=["Another native conversation"], **opts
                )
                self.assertEqual(
                    switched["messages"][0]["text"], "Another native conversation"
                )
                self.assertTrue(
                    self.extract(
                        agent, lastResolvedSession=switched["sessionId"], **opts
                    )["noSession"]
                )
                self.assertTrue(
                    self.extract(
                        agent,
                        resetAt=1,
                        clearedSessions=[launch["sessionId"], switched["sessionId"]],
                        **opts,
                    )["noSession"]
                )
                if agent == "antigravity":
                    self.assertEqual(
                        self.extract(agent, conversationHint=b[:9], **opts)[
                            "sessionId"
                        ],
                        b,
                    )
                if agent == "claude":
                    pid = self.target_process()
                    sessions = self.home / ".claude/sessions"
                    sessions.mkdir()
                    (sessions / f"{pid}.json").write_text(
                        json.dumps({"pid": pid, "sessionId": b})
                    )
                    self.assertEqual(
                        self.extract(agent, pid=pid, **opts)["sessionId"], b
                    )

    def test_claude_restored_and_declined_permissions_retain_native_outcomes(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        events = [{"type": "user", "message": {"content": "Run checks"}}]
        for denial in ["interrupted", "user-rejected"]:
            events.append(
                {
                    "type": "assistant",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": denial,
                                "name": "Bash",
                                "input": {"command": "check"},
                            }
                        ]
                    },
                }
            )
            events.append(
                {
                    "type": "user",
                    "toolDenialKind": denial,
                    "message": {
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": denial,
                                "is_error": True,
                                "content": denial,
                            }
                        ]
                    },
                }
            )
        (folder / (str(uuid4()) + ".jsonl")).write_text(
            "\n".join(map(json.dumps, events))
        )
        turns = self.extract("claude")["messages"]
        self.assertEqual(
            [
                i["result"]["status"]
                for b in turns[1]["blocks"]
                for i in b.get("items", [])
            ],
            ["interrupted", "rejected"],
        )

    def test_claude_tool_outputs_follow_ids_and_never_emit_media(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        records = [
            {
                "type": "assistant",
                "message": {
                    "content": [
                        {
                            "type": "tool_use",
                            "id": "first",
                            "name": "Read",
                            "input": {"path": "a"},
                        },
                        {
                            "type": "tool_use",
                            "id": "second",
                            "name": "Read",
                            "input": {"path": "b"},
                        },
                    ]
                },
            },
            {
                "type": "user",
                "message": {
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": "second",
                            "content": "Missing file",
                            "is_error": True,
                        },
                        {
                            "type": "tool_result",
                            "tool_use_id": "first",
                            "content": [
                                {"type": "image", "source": {"data": "binary data"}},
                                {
                                    "type": "text",
                                    "text": "First line\n" + "x" * 3000 + "\nLast line",
                                },
                            ],
                        },
                    ]
                },
            },
        ]
        (folder / "tools.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in records)
        )
        messages = self.extract("claude")["messages"]
        self.assertEqual(len(messages), 1)
        first, second = messages[0]["blocks"][0]["items"]
        self.assertEqual(second["result"], {"status": "failed", "text": "Missing file"})
        self.assertEqual(first["result"]["status"], "returned")
        self.assertNotIn("binary data", first["result"]["text"])
        self.assertLessEqual(len(first["result"]["text"]), 1200)
        self.assertTrue(first["result"]["text"].endswith("Last line"))

    def test_claude_replays_a_delivered_mid_turn_prompt_once_at_its_native_position(
        self,
    ):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / (str(uuid4()) + ".jsonl")
        first, second, text_block, tool_block, answer = [str(uuid4()) for _ in range(5)]

        def user(uid, text):
            return {"type": "user", "uuid": uid, "message": {"content": text}}

        def assistant(uid, block):
            # Claude writes separate transcript entries for blocks of the same API message.
            return {
                "type": "assistant",
                "uuid": uid,
                "message": {"id": "msg_shared", "content": [block]},
            }

        def queued(kind, prompt, source, mode="prompt"):
            return {
                "type": "attachment",
                "uuid": str(uuid4()),
                "attachment": {
                    "type": "queued_command",
                    "origin": {"kind": kind},
                    "commandMode": mode,
                    "humanTurn": True,
                    "source_uuid": source,
                    "prompt": prompt,
                },
            }

        text = {"type": "text", "text": "Checking it"}
        prefix = [
            {**user(first, "Hidden sidechain copy"), "isSidechain": True},
            user(first, "First"),
            {"type": "queue-operation", "operation": "enqueue", "content": "Steer"},
            assistant(text_block, text),
            assistant(
                tool_block,
                {
                    "type": "tool_use",
                    "name": "Read",
                    "id": "tool1",
                    "input": {"file_path": "a"},
                },
            ),
        ]
        path.write_text("\n".join(map(json.dumps, prefix)) + "\n")
        previous = self.extract("claude")
        self.assertEqual(
            [row["id"] for row in previous["messages"]],
            ["u-" + first, "a-" + text_block],
        )
        steer = queued("human", "Steer", second)
        final = assistant(answer, {"type": "text", "text": "New reply"})
        additions = [
            user(
                str(uuid4()),
                [{"type": "tool_result", "tool_use_id": "tool1", "content": "ok"}],
            ),
            {"type": "queue-operation", "operation": "remove", "content": "Steer"},
            queued("agent", "hidden", str(uuid4())),
            queued("human", "notification", str(uuid4()), "task-notification"),
            steer,
            final,
            steer,
            user(second, "Steer"),
            final,
            user(str(uuid4()), "Steer"),
        ]
        with path.open("a") as f:
            f.writelines(json.dumps(row) + "\n" for row in additions)
        result = self.extract("claude", prevRev=previous["rev"])
        rows = result["messages"]
        self.assertEqual(
            [row["role"] for row in rows],
            ["user", "assistant", "user", "assistant", "user"],
        )
        self.assertEqual(
            [row["text"] for row in rows if row["role"] == "user"],
            ["First", "Steer", "Steer"],
        )
        self.assertEqual(
            [row["id"] for row in rows[:4]],
            ["u-" + first, "a-" + text_block, "u-" + second, "a-" + answer],
        )
        self.assertEqual(rows[1]["blocks"][1]["items"][0]["result"]["text"], "ok")
        self.assertEqual(rows[3]["blocks"], [{"kind": "markdown", "text": "New reply"}])
        archive = self.extract(
            "claude",
            maxTurns=1,
            searchHistory={"query": "Steer", "before": rows[-1]["id"]},
        )
        self.assertEqual([row["id"] for row in archive["messages"]], ["u-" + second])
        self.assertEqual(archive["matchContext"]["u-" + second]["id"], "a-" + answer)

    def test_project_search_uses_the_nearest_worktree_including_linked_gitfiles(self):
        repo = self.home / "repo"
        (self.home / ".git").mkdir()
        (repo / ".git").mkdir(parents=True)
        (repo / ".git/HEAD").write_text("ref: refs/heads/main\n")
        for root in [repo, repo / "linked", self.home / "plain"]:
            cwd = root / "src"
            cwd.mkdir(parents=True)
            if root.name == "linked":
                (root / ".git").write_text("gitdir: ../.git/worktrees/linked\n")
            if root.name == "plain":
                (root / ".git").write_text("empty checkout placeholder\n")
            folder = (
                self.home / ".claude/projects" / re.sub("[^A-Za-z0-9]", "-", str(cwd))
            )
            folder.mkdir(parents=True)
            (folder / (str(uuid4()) + ".jsonl")).write_text(
                json.dumps({"type": "user", "message": {"content": "Find this"}})
            )
            first = self.extract("claude", cwd=str(cwd))
            expected = os.path.normcase(str(cwd if root.name == "plain" else root))
            self.assertEqual(first["worktreeRoot"], expected)
            check = self.extract(
                "claude", cwd=str(cwd), verifyProject=True, prevRev=first["rev"]
            )
            self.assertTrue(check["unchanged"])
            self.assertEqual(check["worktreeRoot"], expected)

    def test_saved_tool_pages_across_harnesses(self):
        sid = str(uuid4())
        output = (
            "先" * 4095
            + "📝the omitted error\n"
            + "\n".join(f"Sample {i:04d} 日本語🌻 text" for i in range(250))
        )
        text = {"type": "text", "text": output}

        def jsonl(path, records, mode="w"):
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open(mode, encoding="utf-8") as f:
                for row in records:
                    f.write(json.dumps(row) + "\n")

        self.copilot_log(
            sid,
            [
                ("tool.execution_start", {"toolCallId": "c", "toolName": "bash"}),
                (
                    "tool.execution_complete",
                    {
                        "toolCallId": "c",
                        "success": True,
                        "result": {"contents": [text]},
                    },
                ),
            ],
        )
        self.grok_session(
            sid,
            [
                ("tool_call", {"toolCallId": "c", "title": "Run"}),
                (
                    "tool_call_update",
                    {
                        "toolCallId": "c",
                        "content": [{"type": "content", "content": text}],
                    },
                ),
                ("tool_call_update", {"toolCallId": "c", "status": "completed"}),
            ],
        )
        jsonl(
            self.rollout(sid, "Run"),
            [
                {"type": "response_item", "payload": payload}
                for payload in [
                    {
                        "type": "function_call",
                        "call_id": "c",
                        "name": "exec_command",
                        "arguments": "{}",
                    },
                    {"type": "function_call_output", "call_id": "c", "output": output},
                ]
            ],
            "a",
        )
        jsonl(
            self.home / ".claude/projects/-repo" / (sid + ".jsonl"),
            [
                {
                    "type": "assistant",
                    "message": {
                        "content": [
                            {"type": "tool_use", "id": "c", "name": "Read", "input": {}}
                        ]
                    },
                },
                {
                    "type": "user",
                    "message": {
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": "c",
                                "content": [
                                    {
                                        "type": "image",
                                        "source": {"data": "excluded-media"},
                                    },
                                    text,
                                ],
                            }
                        ]
                    },
                },
            ],
        )
        jsonl(
            self.home
            / ".gemini/antigravity-cli/brain"
            / sid
            / ".system_generated/logs/transcript.jsonl",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "tool_calls": [{"name": "view_file", "args": {}}],
                },
                {"type": "VIEW_FILE", "status": "DONE", "content": output},
            ],
        )
        self.pi_file(
            "paged.jsonl",
            [
                {
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "toolCall", "id": "c", "name": "bash"}],
                    },
                },
                {
                    "type": "message",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": "c",
                        "content": [text],
                    },
                },
            ],
        )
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
            db.execute(
                "INSERT INTO session_part VALUES ('a2','s',0,?)",
                (
                    json.dumps(
                        {
                            "type": "tool",
                            "tool": "bash",
                            "state": {"status": "completed", "content": [text]},
                        }
                    ),
                ),
            )
            db.commit()
        for agent in (
            "pi",
            "claude",
            "codex",
            "grok",
            "antigravity",
            "copilot",
            "opencode",
        ):
            with self.subTest(agent=agent):
                opts = {"selectedSessionId": sid} if agent == "antigravity" else {}
                if agent in ("copilot", "grok"):
                    opts = {"launchSessionId": sid}
                data = self.extract(agent, **opts)
                msg = next(
                    row for row in data["messages"] if row["role"] == "assistant"
                )
                result = msg["blocks"][0]["items"][0]["result"]
                req = {
                    "sessionId": data["sessionId"],
                    "messageId": msg["id"],
                    "block": 0,
                    "item": 0,
                    "ref": result["ref"],
                }
                self.assertEqual(result["length"], len(output))
                self.assertNotIn("the omitted error", json.dumps(data))
                pages = []
                for offset in (0, 4096, 8192):
                    page = self.extract(
                        agent,
                        outputPage={**req, "offset": offset},
                        prevRev=data["rev"],
                        **opts,
                    )
                    self.assertEqual(set(page), {"ok", "sessionId", "outputPage"})
                    self.assertEqual(page["outputPage"]["offset"], offset)
                    pages.append(page["outputPage"]["text"])
                    self.assertLessEqual(len(pages[-1]), 4096)
                self.assertEqual("".join(pages), output)
                self.assertEqual(pages[0], output[:4096])
                self.assertTrue(pages[1].endswith("\n"))
                self.assertTrue(pages[2].startswith("Sample "))
                if agent == "claude":
                    for wrong in (
                        {"ref": "changed"},
                        {"sessionId": "sibling"},
                        {"messageId": "other"},
                        {"item": -1},
                        {"item": 1},
                        {"offset": 1},
                        {"offset": 16384},
                    ):
                        denied = self.extract(
                            agent, outputPage={**req, "offset": 0, **wrong}, **opts
                        )
                        self.assertFalse(denied["ok"])
                        self.assertNotIn("outputPage", denied)

    def test_tool_output_and_history_search_keep_only_visible_text(self):
        sid = str(uuid4())
        # GNU ls --hyperlink=always; its ST-delimited URI can dwarf the visible filename.
        link = (
            "\x1b]8;;file://private-host/"
            + "p" * 2000
            + "\x1b\\visible.txt\x1b]8;;\x1b\\"
        )
        output = (
            "\x1b]0;private-title\x07" + link + "\t日本語\r\n"
            "\x9d8;;http://hidden\x9cLabel\x9d8;;\x07 "
            "\x1bPprivate\x07still-private\x1b\\OK\r\n"
            "\x1b]9;4;1;25\x07Loading 25%\r\x1b[2KLoading 100%\r\r\n"
            "A\x1b]0;interrupted\x1b[31mB\x1b[0m\x00\x07C\r\n"
            "clipped\x1b]0;hidden again\nnext line\n"
            "layer one: downloading\nlayer two: downloading\n"
            "\x1b[2A\x1b[2Klayer one: extracting\n\x1b[2Klayer two: extracting\n"
            "\x9b2A\x9b2Klayer one: ready\n\x9b2Klayer two: ready"
        )
        self.copilot_log(
            sid,
            [
                ("user.message", {"content": "Run it"}),
                (
                    "tool.execution_start",
                    {
                        "toolCallId": "read",
                        "toolName": "powershell",
                        "arguments": {"command": "ls"},
                    },
                ),
                (
                    "tool.execution_complete",
                    {
                        "toolCallId": "read",
                        "success": True,
                        "result": {"contents": [{"type": "text", "text": output}]},
                    },
                ),
                ("user.message", {"content": "Next"}),
            ],
        )
        turns = self.extract("copilot", launchSessionId=sid)["messages"]
        result = turns[1]["blocks"][0]["items"][0]["result"]
        self.assertEqual(
            result,
            {
                "status": "returned",
                "text": "visible.txt\t日本語\nLabel OK\nLoading 100%\nABC\nclipped\nnext line\nlayer one: ready\nlayer two: ready",
            },
        )
        for query, expected in [
            ("private-host", []),
            ("extracting", []),
            ("layer two: ready", [turns[1]["id"]]),
            ("visible.txt", [turns[1]["id"]]),
        ]:
            found = self.extract(
                "copilot",
                launchSessionId=sid,
                searchHistory={"query": query, "before": turns[2]["id"]},
            )
            self.assertEqual([turn["id"] for turn in found["messages"]], expected)

    def test_codex_finished_turns_keep_the_harness_duration(self):
        path = self.rollout(str(uuid4()), "Start the task")
        events = [
            {
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "Also check this"},
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "Done"}],
                },
            },
            {
                "type": "event_msg",
                "payload": {"type": "task_complete", "duration_ms": 2661},
            },
            {
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "Try again"},
            },
            {
                "type": "event_msg",
                "payload": {"type": "turn_aborted", "duration_ms": 36782},
            },
        ]
        with path.open("a") as file:
            for row in events:
                file.write(json.dumps(row) + "\n")
        result = self.extract("codex")
        self.assertEqual(
            [
                m.get("durationMs")
                for m in result["messages"]
                if m["role"] == "assistant"
            ],
            [2661, 36782],
        )

    def test_codex_keeps_task_completion_errors_once_across_turns(self):
        path = self.rollout(str(uuid4()), "Try")
        error = {"message": json.dumps({"error": {"message": "Invalid choice"}})}
        self.extract("codex")
        events = [
            {"type": "task_complete", "error": error, "duration_ms": 51},
            {"type": "user_message", "message": "Try again"},
            {"type": "error", "message": "Service unavailable"},
            {"type": "turn_complete", "error": {"message": "Service unavailable"}},
            {"type": "user_message", "message": "Incomplete JSON"},
            {"type": "task_complete", "error": {"message": '{"error":'}},
            {"type": "user_message", "message": "Retry"},
            {"type": "task_complete", "error": None},
        ]
        with path.open("a") as stream:
            for event in events:
                stream.write(json.dumps({"type": "event_msg", "payload": event}) + "\n")
        rows = self.extract("codex")["messages"]
        self.assertEqual(
            [m["role"] for m in rows], ["user", "assistant"] * 3 + ["user"]
        )
        self.assertEqual(rows[1]["durationMs"], 51)
        for m, detail in zip(
            rows[1::2],
            ["Invalid choice", "Service unavailable", '{"error":'],
            strict=True,
        ):
            self.assertEqual(len(m["blocks"]), 1)
            (item,) = m["blocks"][0]["items"]
            self.assertEqual(item["title"], "Provider error")
            self.assertEqual(item["result"], {"text": detail, "status": "failed"})

    def test_grok_reports_only_a_final_failure_and_keeps_the_next_turn(self):
        sid = str(uuid4())
        self.grok_session(
            sid,
            [
                ("user_message_chunk", {"content": {"type": "text", "text": "Try"}}),
                ("retry_state", {"type": "failed", "message": "Temporary failure"}),
                (
                    "turn_completed",
                    {
                        "stop_reason": "error",
                        "agent_result": "Bad request",
                        "error": {"message": "Internal error"},
                    },
                ),
                ("user_message_chunk", {"content": {"type": "text", "text": "Retry"}}),
                ("retry_state", {"type": "retrying", "message": "Network failure"}),
                ("agent_message_chunk", {"content": {"type": "text", "text": "OK"}}),
                ("turn_completed", {"stop_reason": "end_turn"}),
            ],
        )
        rows = self.extract("grok", launchSessionId=sid)["messages"]
        self.assertEqual(len(rows), 4)
        (item,) = rows[1]["blocks"][0]["items"]
        self.assertEqual(item["result"], {"text": "Bad request", "status": "failed"})
        self.assertEqual(rows[3]["blocks"], [{"kind": "markdown", "text": "OK"}])

    def test_codex_unavailable_tool_is_a_failed_attempt(self):
        path = self.rollout(str(uuid4()), "Try the change")
        unsupported = "unsupported custom tool call: apply_patch"
        events = [
            {
                "type": "custom_tool_call",
                "name": "apply_patch",
                "call_id": "patch",
                "input": "*** Begin Patch\n*** Add File: note\n+test\n*** End Patch",
            },
            {
                "type": "custom_tool_call_output",
                "call_id": "patch",
                "output": unsupported,
            },
            {
                "type": "function_call",
                "name": "request_user_input",
                "call_id": "ask",
                "arguments": '{"questions":[]}',
            },
            {
                "type": "function_call_output",
                "call_id": "ask",
                "output": "request_user_input is unavailable in Default mode",
            },
            {
                "type": "function_call",
                "name": "exec_command",
                "call_id": "print",
                "arguments": '{"cmd":"cat log"}',
            },
            {
                "type": "function_call_output",
                "call_id": "print",
                "output": unsupported,
            },
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "Later turn"}],
            },
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "Done"}],
            },
        ]
        with path.open("a") as writer:
            for p in events:
                writer.write(json.dumps({"type": "response_item", "payload": p}) + "\n")
        items = self.extract("codex")["messages"][1]["blocks"][0]["items"]
        self.assertEqual(
            [i["result"]["status"] for i in items], ["failed", "failed", "returned"]
        )
        self.assertEqual(items[0]["result"]["text"], unsupported)

        checkpoint = next((self.home / ".herdr-agent-chat-state").glob("chk-*.json"))
        cached = json.loads(checkpoint.read_text())
        cached["v"] = 2
        cached["turns"][1]["blocks"][0]["items"][0]["result"]["status"] = "returned"
        checkpoint.write_text(json.dumps(cached))
        refreshed = self.extract("codex")["messages"][1]["blocks"][0]["items"]
        self.assertEqual(refreshed, items)

    def test_codex_plan_revisions_and_tool_result(self):
        path = self.rollout(str(uuid4()), "Plan a change")

        def plan_call(call_id, status):
            return {
                "type": "function_call",
                "name": "update_plan",
                "call_id": call_id,
                "arguments": json.dumps(
                    {"plan": [{"step": "Read files", "status": status}]}
                ),
            }

        events = [
            plan_call("p1", "in_progress"),
            {"type": "function_call_output", "call_id": "p1", "output": "Plan updated"},
            {
                "type": "function_call",
                "name": "exec_command",
                "call_id": "exec",
                "arguments": '{"cmd":"ls"}',
            },
            {"type": "function_call_output", "call_id": "exec", "output": "README.md"},
            plan_call("p2", "completed"),
            {
                "type": "message",
                "role": "assistant",
                "content": [
                    {
                        "type": "output_text",
                        "text": "<proposed_plan>\n# Next steps\n\nShip.\n</proposed_plan>",
                    }
                ],
            },
        ]
        with path.open("a") as writer:
            for p in events:
                writer.write(json.dumps({"type": "response_item", "payload": p}) + "\n")
        blocks = self.extract("codex")["messages"][-1]["blocks"]
        self.assertEqual(
            [b["kind"] for b in blocks], ["activities", "plan", "proposal"]
        )
        self.assertEqual(blocks[0]["items"][1]["result"]["text"], "README.md")
        self.assertEqual(
            blocks[1]["steps"], [{"label": "Read files", "status": "completed"}]
        )
        self.assertEqual(blocks[2]["text"], "# Next steps\n\nShip.")

    def test_codex_canonical_inputs_rollback_and_rerouted_model(self):
        path = self.rollout(str(uuid4()), "First request")

        def event(kind, **data):
            return {"type": "event_msg", "payload": {"type": kind, **data}}

        def message(role, text, turn):
            return {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": role,
                    "internal_chat_message_metadata_passthrough": {"turn_id": turn},
                    "content": [{"type": "text", "text": text}],
                },
            }

        records = [
            event("user_message", message="First request"),
            message("assistant", "First reply", "one"),
            message("user", "Hidden plugin context", "two"),
            event("user_message", message="Discard me"),
            message("user", "Discard me", "two"),
            message("assistant", "Old reply", "two"),
            event("thread_rolled_back", num_turns=1),
            event("user_message", message="Replacement request"),
            {"type": "turn_context", "payload": {"model": "default-model"}},
            event("model_reroute", to_model="actual-model"),
            message("assistant", "Partial reply", "three"),
            event("turn_aborted"),
        ]
        with path.open("a") as stream:
            stream.writelines(json.dumps(row) + "\n" for row in records)
        result = self.extract("codex", maxTurns=1)
        self.assertEqual(result["firstUser"]["text"], "First request")
        full = self.extract("codex", prevRev=result["rev"], maxTurns=40)
        self.assertFalse(full["unchanged"])
        self.assertEqual(
            [m["text"] for m in full["messages"] if m["role"] == "user"],
            ["First request", "Replacement request"],
        )
        self.assertEqual(full["messages"][-1]["model"], "actual-model")
        self.assertEqual(
            full["messages"][-1]["blocks"][-1]["items"][0]["title"], "Turn interrupted"
        )
        self.assertNotIn("Old reply", json.dumps(full))

    def rewound_rollout(self):
        uid, chunk = str(uuid4()), str(uuid4())
        parent = self.rollout(uid, "Inherited request")
        prefix = parent.stat().st_size
        with parent.open("ab") as out:
            out.write(
                b'{"type":"event_msg","payload":{"type":"user_message","message":"Discarded suffix"}}\n'
            )
        tip = parent.with_name(f"rollout-test-{uid}_{chunk}.jsonl")
        header = {
            "type": "session_meta",
            "payload": {
                "id": uid,
                "cwd": "/repo",
                "source": "cli",
                "history_base": {"thread_id": uid, "end_byte_offset": prefix},
            },
        }
        latest = {
            "type": "event_msg",
            "payload": {"type": "user_message", "message": "New request"},
        }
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
            pid = (
                self.target_process(lock.fileno())
                if Path("/proc/self/fd").is_dir()
                else None
            )
            # On platforms without /proc, evidence from the terminal selects the rewound file.
            result = self.extract("codex", pid=pid, fingerprint=["New request"])
            self.assertEqual(result["sessionId"], tip.name)
            self.assertEqual(
                [m["text"] for m in result["messages"]],
                ["Inherited request", "New request"],
            )
            parent.write_text("{}\n")
            self.assertTrue(
                self.extract(
                    "codex", pid=pid, fingerprint=["New request"], prevRev=result["rev"]
                )["noSession"]
            )

    def test_codex_missing_decoder_only_matters_for_a_plausible_session(self):
        (self.home / "compression.py").write_text("raise ImportError\n")
        uid = str(uuid4())
        plain = self.rollout(uid, "An archived request")
        packed = plain.rename(plain.with_suffix(".jsonl.zst"))
        now = int(time.time() * 1000)

        def extract(**options):
            return self.extract("codex", env={"PATH": ""}, createdMs=now, **options)

        os.utime(packed, (1, 1))
        self.assertTrue(extract()["noSession"])
        self.assertTrue(extract(fingerprint=["Brand new request"])["noSession"])
        for request in (
            {"isResumed": True},
            {"selectedSessionId": packed.name},
            {"launchSessionId": uid, "isResumed": True},
            {"prevSessionPath": str(packed)},
        ):
            self.assertIn("Python 3.14+ or zstd", extract(**request)["error"])

        os.utime(packed)
        with closing(sqlite3.connect(self.home / ".codex/state_5.sqlite")) as db:
            db.execute("CREATE TABLE threads(id TEXT, cwd TEXT, rollout_path TEXT)")
            db.execute(
                "INSERT INTO threads VALUES (?, ?, ?)", (uid, "/other", str(packed))
            )
            db.commit()
            self.assertTrue(extract()["noSession"])
            self.assertTrue(extract(isResumed=True)["noSession"])
            self.assertIn("Python 3.14+ or zstd", extract(cwd="/other")["error"])
            self.assertIn("Python 3.14+ or zstd", extract(launchSessionId=uid)["error"])
            db.execute("UPDATE threads SET cwd='/repo'")
            db.commit()
            self.assertIn("Python 3.14+ or zstd", extract()["error"])

        active = self.rollout(str(uuid4()), "New request")
        self.assertEqual(extract()["sessionId"], active.name)
        self.assertIn(
            "Python 3.14+ or zstd", extract(selectedSessionId=packed.name)["error"]
        )

    def test_codex_corrupt_archive_does_not_abort_live_session_discovery(self):
        if sys.version_info < (3, 14):
            self.skipTest("compression.zstd requires Python 3.14+")
        plain = self.rollout(str(uuid4()), "A corrupt archive")
        packed = plain.rename(plain.with_suffix(".jsonl.zst"))
        current = self.rollout(str(uuid4()), "The active tab")
        self.assertEqual(self.extract("codex")["sessionId"], current.name)
        failed = self.extract("codex", selectedSessionId=packed.name)
        self.assertFalse(failed["ok"])
        self.assertIn("compressed Codex history", failed["error"])

    def test_codex_rewinds_compressed_history_uses_uncompressed_offset(self):
        if sys.version_info < (3, 14):
            self.skipTest("compression.zstd requires Python 3.14+")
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

    def test_codex_shell_messages_reconcile_in_either_order_across_partial_reads(self):
        path = self.rollout(str(uuid4()), "previous")

        def append(row):
            with path.open("a") as out:
                out.write(json.dumps(row) + "\n")
            return self.extract("codex")["messages"]

        def event(kind, **fields):
            return {"type": "event_msg", "payload": {"type": kind, **fields}}

        def response(role, text, **meta):
            return {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": role,
                    "content": [{"type": "text", "text": text}],
                    "internal_chat_message_metadata_passthrough": meta,
                },
            }

        append(response("assistant", "first answer"))
        for i, (code, status, output) in enumerate(
            [
                (0, "completed", "echo\n</user_shell_command>"),
                (1, "failed", "bad"),
                (-1, "interrupted", "command aborted by user"),
            ]
        ):
            turn = f"turn-{i}"
            command = "printf さくら"
            text = (
                f"<user_shell_command>\n<command>\n{command}\n</command>\n<result>\n"
                f"Exit code: {code}\nDuration: 0.0123 seconds\nOutput:\n{output}\n</result>\n</user_shell_command>"
            )
            wrapper = response(
                "user", text, turn_id=turn, content_item_kinds=["shell.user_command"]
            )
            native = event(
                "item_completed",
                turn_id=turn,
                item={
                    "type": "CommandExecution",
                    "id": f"cmd-{i}",
                    "source": "user_shell",
                    "command": ["/usr/bin/zsh", "-lc", command],
                    "status": "failed" if code else "completed",
                    "aggregated_output": output,
                    "exit_code": code,
                },
            )
            append(event("task_started", turn_id=turn))
            rows = [native, wrapper] if i == 0 else [wrapper, native]
            rows.insert(1, {"payload": {}})
            rows.append(
                event(
                    "turn_aborted" if code == -1 else "task_complete",
                    turn_id=turn,
                    duration_ms=1520,
                )
            )
            for row in rows:
                msgs = append(row)
                self.assertEqual(len(msgs), 4 + 2 * i)
                self.assertEqual(
                    msgs[1]["blocks"], [{"kind": "markdown", "text": "first answer"}]
                )
                self.assertEqual(msgs[-2]["text"], "!" + command)
                items = msgs[-1]["blocks"][0]["items"]
                self.assertEqual(len(items), 1)
                self.assertEqual(items[0]["result"], {"status": status, "text": output})
            self.assertEqual(msgs[-1]["durationMs"], 1520)
        append(event("task_started", turn_id="other"))
        items = append(event("turn_aborted", turn_id="other"))[-1]["blocks"][0]["items"]
        self.assertEqual(
            [i["title"] for i in items], ["Shell command", "Turn interrupted"]
        )
        self.assertEqual(append(response("user", text))[-1]["text"], text)

    def test_codex_reports_persisted_output_truncation_without_losing_either_end(self):
        log = self.rollout(str(uuid4()), "existing")
        body = (
            "first\n"
            + "x" * 32000
            + "\n... command output truncated for persistence ...\n"
            + "y" * 32000
            + "\nlast\n"
        )
        row = {
            "type": "event_msg",
            "payload": {
                "type": "item_completed",
                "turn_id": "run",
                "item": {
                    "source": "user_shell",
                    "command": ["/bin/bash", "-lc", "seq 1 20000"],
                    "type": "CommandExecution",
                    "exit_code": 0,
                    "status": "completed",
                    "aggregated_output": body,
                },
            },
        }
        with log.open("a") as out:
            out.write(json.dumps(row) + "\n")
        item = self.extract("codex")["messages"][-1]["blocks"][0]["items"][0]
        self.assertEqual(item["title"], "Shell command · output truncated")
        self.assertEqual(item["result"]["status"], "completed")
        self.assertTrue(item["result"]["text"].startswith("first\n"))
        self.assertTrue(item["result"]["text"].endswith("\nlast"))

    def test_codex_daemon_disambiguates_matching_visible_text_with_a_unique_thread_title(
        self,
    ):
        a, b, c = (str(uuid4()) for _ in range(3))
        prompt = "Same question and answer in a shared project"
        first, second = self.rollout(a, prompt), self.rollout(b, prompt)
        other = self.rollout(c, "A different visible message")
        title = "Thread 桜 | one"
        options = dict(codexTitle=title, fingerprint=[prompt])
        self.assertTrue(self.extract("codex", **options)["noSession"])
        db = self.home / ".codex/state_5.sqlite"
        with closing(sqlite3.connect(db)) as conn:
            conn.execute(
                "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT)"
            )
            conn.executemany(
                "INSERT INTO threads VALUES (?, ?, ?)",
                [
                    (a, str(first), title),
                    (b, str(second), "Second"),
                    (c, str(other), "Other"),
                ],
            )
            conn.commit()
            self.assertEqual(self.extract("codex", **options)["sessionId"], first.name)
            self.assertEqual(
                self.extract("codex", **dict(options, codexTitle="Second"))[
                    "sessionId"
                ],
                second.name,
            )
            self.assertTrue(
                self.extract("codex", **dict(options, codexTitle="Other"))["noSession"]
            )
            self.assertTrue(
                self.extract(
                    "codex", **dict(options, fingerprint=["Not in either session"])
                )["noSession"]
            )
            self.assertTrue(self.extract("codex", codexTitle=title)["noSession"])
            conn.execute("UPDATE threads SET title=? WHERE id=?", (title, b))
            conn.commit()
            self.assertTrue(self.extract("codex", **options)["noSession"])
            conn.execute("UPDATE threads SET title='Second' WHERE id=?", (b,))
            conn.execute(
                "UPDATE threads SET rollout_path=? WHERE id=?", (str(other), a)
            )
            conn.commit()
            self.assertTrue(self.extract("codex", **options)["noSession"])

    def test_codex_large_outputs_can_hide_all_turn_text_from_the_last_24_kib(self):
        a = self.rollout(str(uuid4()), "old unrelated prompt")
        b = self.rollout(str(uuid4()), "QA-手元の会話")
        for file in [a, b]:
            with file.open("a") as out:
                out.write(
                    json.dumps(
                        {
                            "type": "event_msg",
                            "payload": {"type": "other", "data": "x" * 50000},
                        }
                    )
                    + "\n"
                )
        picked = self.extract("codex", fingerprint=["QA-手元の会話"])
        self.assertEqual(picked.get("sessionId"), b.name)
        self.assertTrue(self.extract("codex", fingerprint=["x" * 20])["noSession"])

    def test_incomplete_text_parts_do_not_hide_the_rest_of_a_command_turn(self):
        parts = [
            {"type": "text", "text": None},
            {"type": "text", "text": {"partial": True}},
            {"type": "text", "text": "/review sample"},
        ]
        path = self.home / ".claude/projects/-repo/mixed.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(
            json.dumps({"type": "user", "message": {"content": parts}}) + "\n",
            encoding="utf-8",
        )
        with self.subTest("claude"):
            result = self.extract("claude")
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["messages"][0]["text"], "/review sample")
        path = self.rollout(str(uuid4()), "/review sample")
        with path.open("a", encoding="utf-8") as stream:
            stream.write(
                json.dumps(
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "content": [
                                *parts[:2],
                                {"type": "output_text", "text": "Ready"},
                            ],
                        },
                    }
                )
                + "\n"
            )
        with self.subTest("codex"):
            result = self.extract("codex")
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["messages"][-1]["blocks"][-1]["text"], "Ready")

    def test_partial_codex_activity_preserves_the_surrounding_messages(self):
        path = self.rollout(str(uuid4()), "/review sample")

        def event(kind, **data):
            return {"type": "event_msg", "payload": {"type": kind, **data}}

        def response(kind, **data):
            return {"type": "response_item", "payload": {"type": kind, **data}}

        entries = [
            response("reasoning", summary=1),
            response(
                "reasoning",
                summary=[
                    {"text": {"partial": True}},
                    {"type": "summary_text", "text": "Reading the file"},
                ],
            ),
            event(
                "item_completed",
                item={
                    "type": "CommandExecution",
                    "id": "cmd",
                    "command": ["git", None, "status"],
                    "status": "completed",
                    "aggregated_output": "result kept",
                },
            ),
            event(
                "item_completed",
                item={
                    "type": "FileChange",
                    "id": "patch",
                    "changes": True,
                    "stdout": "patch output",
                },
            ),
            response("function_call", name="read", call_id=[], arguments={}),
            response("function_call_output", call_id={}, output="unrelated result"),
            event("token_count", info={"total_token_usage": {"total_tokens": 12345}}),
            event("token_count", info=["partial"]),
            event("token_count", info={"total_token_usage": "partial"}),
            event(
                "token_count", info={"total_token_usage": {"total_tokens": "pending"}}
            ),
            response(
                "message",
                role="assistant",
                content=[{"type": "output_text", "text": "Ready"}],
            ),
        ]
        with path.open("a", encoding="utf-8") as stream:
            for entry in entries:
                stream.write(json.dumps(entry) + "\n")
        result = self.extract("codex")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["messages"][0]["text"], "/review sample")
        blocks = result["messages"][-1]["blocks"]
        shown = json.dumps(blocks)
        self.assertIn("Reading the file", shown)
        self.assertIn("result kept", shown)
        self.assertIn("patch output", shown)
        self.assertNotIn("unrelated result", shown)
        self.assertEqual(blocks[-1]["text"], "Ready")
        self.assertEqual(result["context"], "12K tokens total")

    def test_codex_image_wrappers_pair_with_the_native_user_item(self):
        path = self.rollout(str(uuid4()), "literal <image> and </image>")
        label = "[Image #1] [Image #2]  compare these"
        opening = '<image name=[Image #1] path="/tmp/codex-clipboard-abc.png">'
        content = [
            {"type": "input_text", "text": opening},
            {"type": "input_image", "image_url": "data:image/png;base64,AA=="},
            {"type": "input_text", "text": "</image>"},
            {"type": "input_text", "text": "<image name=[Image #2]>"},
            {"type": "input_image", "image_url": "data:image/png;base64,AA=="},
            {"type": "input_text", "text": "</image>"},
            {"type": "input_text", "text": label},
        ]
        records = [
            {
                "type": "response_item",
                "payload": {"type": "message", "role": "user", "content": content},
            },
            {
                "type": "event_msg",
                "payload": {
                    "type": "item_completed",
                    "item": {
                        "type": "UserMessage",
                        "content": [
                            {"type": "local_image", "path": "hidden.png"},
                            {"type": "image", "url": "hidden"},
                            {"type": "text", "text": label},
                        ],
                    },
                },
            },
        ]
        previous = self.extract("codex")
        for record in records:
            with path.open("a") as out:
                out.write(json.dumps(record) + "\n")
            previous = self.extract(
                "codex",
                prevSessionId=previous["sessionId"],
                prevSessionPath=previous["sessionPath"],
                prevRev=previous["rev"],
            )
            users = [r for r in previous["messages"] if r["role"] == "user"]
            self.assertEqual(
                [r["text"] for r in users], ["literal <image> and </image>", label]
            )
            self.assertEqual(users[-1]["attachments"], 2)
        self._assert_cold_parity("codex", previous)
        with path.open("a") as out:
            out.write(
                json.dumps(
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "user",
                            "content": [content[0], content[2]],
                        },
                    }
                )
                + "\n"
            )
        self.assertEqual(
            self.extract("codex")["messages"][-1]["text"], opening + "\n</image>"
        )

    def test_codex_native_items_and_exact_user_whitespace(self):
        path = self.rollout(str(uuid4()), "  same text\n")

        def event(item):
            return {
                "type": "event_msg",
                "payload": {"type": "item_completed", "item": item},
            }

        def response(payload):
            return {"type": "response_item", "payload": payload}

        records = [
            {
                "type": "event_msg",
                "payload": {"type": "user_message", "message": "same text"},
            },
            event(
                {
                    "type": "UserMessage",
                    "content": [
                        {"type": "text", "text": "  same text\n"},
                        {"type": "local_image", "path": "hidden.png"},
                    ],
                }
            ),
            response(
                {
                    "type": "function_call",
                    "call_id": "c",
                    "name": "exec_command",
                    "arguments": '{"cmd":"my_tool"}',
                }
            ),
            event(
                {
                    "type": "CommandExecution",
                    "id": "c",
                    "command": ["my_tool"],
                    "exit_code": 4,
                    "status": "failed",
                    "aggregated_output": "bad flags",
                }
            ),
            response(
                {
                    "type": "function_call_output",
                    "call_id": "c",
                    "output": "wrapper text",
                }
            ),
            event(
                {
                    "type": "FileChange",
                    "id": "p",
                    "status": "declined",
                    "stderr": "Approval declined",
                    "changes": {"a": {}},
                }
            ),
            response(
                {
                    "type": "custom_tool_call",
                    "call_id": "p",
                    "name": "apply_patch",
                    "input": "*** Begin Patch\n*** Add File: a\n+b\n*** End Patch",
                }
            ),
            event(
                {
                    "type": "CommandExecution",
                    "id": "other",
                    "command": ["ls"],
                    "exit_code": 0,
                    "status": "completed",
                    "aggregated_output": "README.md",
                }
            ),
        ]
        partial = self.extract("codex")
        self.assertEqual(partial["messages"][0]["text"], "  same text\n")
        for batch in (records[:1], records[1:2], records[2:]):
            with path.open("a") as out:
                out.writelines(json.dumps(record) + "\n" for record in batch)
            partial = self.extract(
                "codex",
                prevSessionId=partial["sessionId"],
                prevSessionPath=partial["sessionPath"],
                prevRev=partial["rev"],
            )
            self.assertEqual(sum(m["role"] == "user" for m in partial["messages"]), 1)
        self._assert_cold_parity("codex", partial)
        messages = partial["messages"]
        self.assertEqual(len(messages), 2)
        self.assertEqual(
            (messages[0]["text"], messages[0]["attachments"]), ("  same text\n", 1)
        )
        failed, patch, standalone = messages[1]["blocks"][0]["items"]
        self.assertEqual(failed["result"], {"status": "failed", "text": "bad flags"})
        self.assertEqual(patch["patch"]["file"], "a")
        self.assertEqual(
            patch["result"], {"status": "rejected", "text": "Approval declined"}
        )
        self.assertEqual(
            standalone["result"], {"status": "completed", "text": "README.md"}
        )
        self.assertTrue(self.extract("codex", cwd="/")["noSession"])

    def test_claude_custom_profile_and_generated_user_envelopes(self):
        config = self.home / "isolated profile"
        root = config / "projects/-repo-path"
        root.mkdir(parents=True)

        def user(text, **fields):
            return {"type": "user", "message": {"content": text}, **fields}

        records = [
            user("First request"),
            user("A private synthetic summary", isCompactSummary=True),
            {"type": "system", "subtype": "compact_boundary"},
            user("[Request interrupted by user]"),
            user("<bash-input>echo hi</bash-input>"),
            user("<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>"),
            user(
                "<command-message>review</command-message><command-name>/review</command-name><command-args>a b</command-args>"
            ),
            user("<task-notification>background update</task-notification>"),
            user(
                "<local-command-stdout>example</local-command-stdout>\nLiteral example above"
            ),
            {"type": "custom-title", "customTitle": "Chosen name"},
            {"type": "ai-title", "aiTitle": "Late generated name"},
            {
                "type": "assistant",
                "isApiErrorMessage": True,
                "message": {
                    "model": "<synthetic>",
                    "content": [{"type": "text", "text": "Unavailable"}],
                },
            },
        ]
        (root / "s.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        result = self.extract(
            "claude", env={"CLAUDE_CONFIG_DIR": str(config)}, cwd="/repo_path", pid=None
        )
        self.assertEqual(
            [m["text"] for m in result["messages"] if m["role"] == "user"],
            [
                "First request",
                "!echo hi",
                "/review a b",
                "<local-command-stdout>example</local-command-stdout>\nLiteral example above",
            ],
        )
        self.assertEqual(result["title"], "Chosen name")
        self.assertEqual(
            result["messages"][-1]["blocks"][0]["items"][0]["result"],
            {"status": "failed", "text": "Unavailable"},
        )

    def test_claude_custom_commands_need_a_matching_local_expansion(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / "commands.jsonl"
        args = "日本語の引数 🌱\n小さい 例.md"
        markup = (
            "<command-message>qa_call</command-message>\n"
            "<command-name>/qa_call</command-name>\n"
            f"<command-args>{args}</command-args>"
        )
        user = {
            "type": "user",
            "turnOrigin": "human",
            "uuid": "A",
            "promptId": "first",
            "message": {"role": "user", "content": markup},
        }
        expansion = {
            "type": "user",
            "isMeta": True,
            "turnCompanion": True,
            "rowSource": "local",
            "parentUuid": "A",
            "promptId": "first",
            "message": {
                "role": "user",
                "content": [{"type": "text", "text": "expanded body"}],
            },
        }

        def write(*rows):
            with path.open("a", encoding="utf8") as out:
                for row in rows:
                    out.write(json.dumps(row, ensure_ascii=False) + "\n")

        write(user)
        before = self.extract("claude")
        self.assertEqual(before["messages"][0]["text"], markup)
        write(expansion)
        after = self.extract(
            "claude",
            prevRev=before["rev"],
            prevSessionId=before["sessionId"],
            allowDelta=True,
        )
        actual = (
            merge_delta(before["messages"], after)
            if after.get("delta")
            else after["messages"]
        )
        self.assertEqual([m["text"] for m in actual], ["/qa_call " + args])
        self.assertEqual(actual[0]["id"], "u-A")
        self.assertEqual(after["title"], "/qa_call " + args)
        write(
            dict(user, uuid="B", promptId="second"),
            dict(expansion, parentUuid="A", promptId="second"),
            dict(expansion, parentUuid="B", promptId="first"),
            dict(expansion, parentUuid="B", promptId="second", isSidechain=True),
            dict(user, uuid="C", promptId="third"),
        )
        result = self.extract("claude")
        self.assertEqual(
            [m["text"] for m in result["messages"]],
            ["/qa_call " + args, markup, markup],
        )
        self.assertNotIn("expanded body", json.dumps(result))

    def test_claude_preserves_literal_tags_and_pairs_local_shell_output(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / "claude-shell.jsonl"
        literal = [
            "<bash-input>QA-835-さくら</bash-input>",
            "<system-reminder>QA-836-メモ</system-reminder>の意味は？",
            "<bash-stdout>quoted</bash-stdout><bash-stderr></bash-stderr>",
            "<command-name>/help</command-name>",
        ]

        def add(value, **fields):
            with path.open("a", encoding="utf8") as out:
                row = {"type": "user", "message": {"content": value}, **fields}
                out.write(json.dumps(row, ensure_ascii=False) + "\n")

        for text in literal:
            add(text, turnOrigin="human")
        add("<bash-input>printf example</bash-input>", rowSource="local", uuid="run")
        data = self.extract("claude")
        self.assertEqual(
            [m["text"] for m in data["messages"]], [*literal, "!printf example"]
        )
        output = "</bash-stdout>\n<system-reminder>実行結果</system-reminder>"
        add(
            f"<bash-stdout>{output}</bash-stdout><bash-stderr>warning</bash-stderr>",
            rowSource="local",
            parentUuid="run",
            uuid="out",
            turnOrigin="human",
        )
        data = self.extract("claude")
        self.assertEqual(len(data["messages"]), len(literal) + 2)
        item = data["messages"][-1]["blocks"][0]["items"][0]
        self.assertEqual(item["title"], "Shell command")
        self.assertEqual(
            item["result"], {"status": "returned", "text": output + "\nwarning"}
        )

    def test_claude_decodes_pasted_text_once_and_preserves_literal_delimiters(self):
        folder = self.home / ".claude/projects/-repo"
        folder.mkdir(parents=True)
        path = folder / "pasted.jsonl"
        body = 'First\n\n   日本語 🌸 "quotes"  \nLast'
        literal = '<pasted_content id="cafe">\nexample\n</pasted_content id="cafe">'
        escaped = literal.replace("<", "<\\")
        envelope = '\n\n<pasted_content id="9c5a">\n{}\n</pasted_content id="9c5a">\n'
        malformed = envelope.format(body).replace(
            '/pasted_content id="9c5a"', '/pasted_content id="9c5b"'
        )
        rows = [
            (envelope.format(body), body),
            (escaped, literal),
            (envelope.format(escaped), literal),
            ("prefix ok " + envelope.format(body), "prefix ok " + body),
            (envelope.format(body), body),
            (malformed, malformed.strip()),
            (literal, literal),
            (
                envelope.format("<bash-input>echo example</bash-input>"),
                "<bash-input>echo example</bash-input>",
            ),
        ]
        path.write_text(
            "".join(
                json.dumps(
                    {
                        "type": "user",
                        "turnOrigin": "human",
                        "promptSource": "typed",
                        "uuid": f"row-{i}",
                        "message": {"role": "user", "content": content},
                    }
                )
                + "\n"
                for i, (content, _) in enumerate(rows)
            )
        )
        expected = [value for _, value in rows]
        self.assertEqual(
            [m["text"] for m in self.extract("claude")["messages"]], expected
        )
        checkpoint = next((self.home / ".herdr-agent-chat-state").glob("chk-*.json"))
        stale = json.loads(checkpoint.read_text())
        stale["v"] = 4
        stale["turns"][0]["text"] = rows[0][0]
        checkpoint.write_text(json.dumps(stale))
        self.assertEqual(
            [m["text"] for m in self.extract("claude")["messages"]], expected
        )

    def test_pi_errors_and_compaction_survive_empty_reply(self):
        self.pi_file(
            "failure.jsonl",
            [
                {"type": "message", "message": {"role": "user", "content": "Try"}},
                {
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [],
                        "stopReason": "error",
                        "errorMessage": "Model unavailable",
                    },
                },
                {"type": "compaction", "summary": "Retained context"},
                {
                    "type": "message",
                    "message": {"role": "assistant", "stopReason": "aborted"},
                },
            ],
        )
        items = self.extract("pi")["messages"][-1]["blocks"][0]["items"]
        self.assertEqual(
            [item["title"] for item in items],
            ["Provider error", "Context compacted", "Turn interrupted"],
        )
        self.assertEqual(items[0]["result"]["text"], "Model unavailable")

    def test_antigravity_only_pairs_unambiguous_tool_steps(self):
        uid = str(uuid4())
        folder = (
            self.home / ".gemini/antigravity-cli/brain" / uid / ".system_generated/logs"
        )
        folder.mkdir(parents=True)
        call = {"name": "view_file", "args": {"AbsolutePath": '"/repo/README.md"'}}
        records = [
            {"type": "PLANNER_RESPONSE", "tool_calls": [call]},
            {"type": "VIEW_FILE", "status": "DONE", "content": "First line"},
            {"type": "PLANNER_RESPONSE", "tool_calls": [call, call]},
            {"type": "VIEW_FILE", "status": "DONE", "content": "Ambiguous"},
        ]
        (folder / "transcript.jsonl").write_text(
            "".join(json.dumps(r) + "\n" for r in records)
        )
        items = self.extract("antigravity", selectedSessionId=uid)["messages"][0][
            "blocks"
        ][0]["items"]
        self.assertEqual(
            items[0]["result"], {"status": "completed", "text": "First line"}
        )
        self.assertNotIn("result", items[1])
        self.assertNotIn("result", items[2])

    def test_opencode_matches_the_windows_project_across_path_formats(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session (id, title, directory, time_updated);
                CREATE TABLE message (id, session_id, time_created, data);
                CREATE TABLE part (id, message_id, time_created, data);
                INSERT INTO session_v2 VALUES ('v2','Windows','C:/Users/Été/開発/',1),
                    ('other','Other','C:/Users/Été/開発-old',3), ('posix','Case','/repo/src',1);
                INSERT INTO session_message VALUES ('one','v2','user',1,1,'{"text":"exact project"}');
                INSERT INTO session VALUES ('v1','Share','//server/share/Project',2);
                INSERT INTO message VALUES ('m','v1',1,'{"role":"user"}');
                INSERT INTO part VALUES ('p','m',1,'{"type":"text","text":"on share"}');
            """)
        for cwd, sid in (
            (r"C:\Users\Été\開発", "v2"),
            ("c:/users/été/開発", "v2"),
            (r"\\server\share\project", "v1"),
        ):
            with self.subTest(cwd=cwd):
                result = self.extract("opencode", cwd=cwd)
                self.assertEqual(result.get("sessionId"), sid, result)
        for cwd in [r"C:\Users\Été", r"D:\Users\Été\開発", "/repo/SRC", r"/repo\src"]:
            self.assertTrue(self.extract("opencode", cwd=cwd)["noSession"], cwd)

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
            part = {
                "type": "tool",
                "tool": "read",
                "state": {
                    "status": "error",
                    "error": "Missing",
                    "input": {"path": "file"},
                },
            }
            db.execute("INSERT INTO part VALUES ('p', 'm', 1, ?)", (json.dumps(part),))
            db.commit()
        initial = self.extract("opencode")
        items = initial["messages"][0]["blocks"][0]["items"]
        self.assertEqual(items[0]["result"], {"status": "failed", "text": "Missing"})
        self.assertTrue(self.extract("opencode", prevRev=initial["rev"])["unchanged"])
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            part["state"] = {
                "status": "completed",
                "output": "Found after retry",
                "input": {"path": "file"},
            }
            db.execute("UPDATE part SET data=?", (json.dumps(part),))
            db.execute(
                "INSERT INTO session VALUES ('other', 'Sibling chat', '/repo', 2)"
            )
            db.commit()
        self.assertTrue(self.extract("opencode")["noSession"])
        updated = self.extract(
            "opencode", fingerprint=["Found after retry"], prevRev=initial["rev"]
        )
        self.assertEqual(
            updated["messages"][0]["blocks"][0]["items"][0]["result"]["text"],
            "Found after retry",
        )

    def test_opencode_keeps_the_command_and_response_when_error_data_is_text(self):
        root = self.home / ".local/share/opencode"
        root.mkdir(parents=True)
        dbfile = root / "opencode.db"
        with closing(sqlite3.connect(dbfile)) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                INSERT INTO session_v2 VALUES ('s','Main','/repo',1);
                INSERT INTO session_message VALUES ('q','s','user',1,1,'{"text":"/review"}');
            """)
            response = {
                "content": [
                    {"type": "reasoning", "text": "Reading"},
                    {"type": "text", "text": "First result"},
                ],
                "error": {"name": "APIError", "data": "Unexpected end of JSON input"},
            }
            db.execute(
                "INSERT INTO session_message VALUES ('a','s','assistant',2,2,?)",
                (json.dumps(response),),
            )
            db.commit()
        result = self.extract("opencode")
        self.assertTrue(result["ok"], result)
        user, answer = result["messages"]
        self.assertEqual(user["text"], "/review")
        thinking, prose, errors = answer["blocks"]
        self.assertEqual(thinking["items"][0]["kind"], "thinking")
        self.assertEqual(prose["text"], "First result")
        notice = errors["items"][0]
        self.assertEqual(notice["title"], "Provider error")
        self.assertEqual(notice["result"]["text"], "Unexpected end of JSON input")

    def test_opencode_keeps_valid_messages_and_parts_around_an_interrupted_command(
        self,
    ):
        root = self.home / ".local/share/opencode"
        root.mkdir(parents=True)
        dbfile = root / "opencode.db"
        with closing(sqlite3.connect(dbfile)) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session_part (id, session_id, message_id, ordinal, data);
                INSERT INTO session_v2 VALUES ('s','Main','/repo',1);
                INSERT INTO session_message VALUES
                    ('bad','s','user',1,1,'{"text":{"pending":true}}'),
                    ('q','s','user',2,2,'{"text":"/review 追記","files":false}'),
                    ('a','s','assistant',3,3,'{"error":{"type":"aborted"}}');
                INSERT INTO session_part VALUES
                    ('first','s','a',0,'{"type":"text","text":"Start"}'),
                    ('partial','s','a',1,'{"type":"tool"'),
                    ('last','s','a',2,'{"type":"text","text":"Last"}');
            """)
            db.commit()
        result = self.extract("opencode")
        self.assertTrue(result["ok"], result)
        user, answer = result["messages"]
        self.assertEqual(user["text"], "/review 追記")
        self.assertEqual(user["attachments"], 0)
        self.assertEqual(answer["blocks"][0]["text"], "Start\n\nLast")
        self.assertEqual(answer["blocks"][-1]["items"][0]["title"], "Turn interrupted")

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
                db.execute(
                    "INSERT INTO session_message VALUES (?,?,?,?,?,?)",
                    (str(seq), "s", kind, seq, seq, json.dumps(data)),
                )

            entry(
                1, "user", text="A" + "💻" * 3000 + "Z", files=[{"data": "do not send"}]
            )
            entry(2, "user", text="Next")
            entry(3, "user", text="Last")
            for i in range(4, 31):
                entry(i, "assistant", content=[{"type": "text", "text": str(i)}])
            entry(
                31,
                "assistant",
                content=[
                    {
                        "type": "tool",
                        "name": "read",
                        "state": {
                            "status": "completed",
                            "content": [
                                {"type": "text", "text": "Output"},
                                {"type": "file", "url": "do not send"},
                            ],
                        },
                    },
                    {
                        "type": "tool",
                        "name": "edit",
                        "state": {
                            "status": "error",
                            "error": {"type": "denied", "message": "Denied"},
                        },
                    },
                    {
                        "type": "tool",
                        "name": "write",
                        "state": {
                            "input": {"path": "note.md", "content": "example"},
                            "status": "error",
                            "error": {
                                "type": "aborted",
                                "message": "The user declined this tool call",
                            },
                        },
                    },
                    {
                        "type": "tool",
                        "name": "read",
                        "state": {
                            "status": "error",
                            "error": {"type": "aborted", "message": "Interrupted"},
                        },
                    },
                ],
            )
            entry(32, "compaction", status="completed", summary="Summary")
            entry(
                33,
                "assistant",
                content=[],
                time={"created": 33, "completed": 2751},
                error={"type": "aborted", "message": "Interrupted"},
            )
            db.commit()
        opts = {
            "env": {"XDG_DATA_HOME": str(root.parent), "OPENCODE_DB": dbfile.name},
            "pid": None,
        }
        result = self.extract("opencode", maxTurns=1, **opts)
        self.assertEqual(result["sessionId"], "s")
        self.assertEqual(result["provider"], "provider")
        self.assertEqual(result["firstUser"]["attachments"], 1)
        self.assertEqual(len(result["firstUser"]["text"]), 2200)
        self.assertTrue(result["firstUser"]["text"].startswith("A"))
        self.assertTrue(result["firstUser"]["text"].endswith("Z"))
        self.assertNotIn("do not send", json.dumps(result))
        latest = result["messages"][0]
        self.assertEqual(latest["timestamp"], 2751)
        self.assertEqual(
            latest["blocks"][0]["text"].split("\n\n"), list(map(str, range(4, 31)))
        )
        items = latest["blocks"][1]["items"]
        self.assertEqual(
            [i["result"] for i in items[:2]],
            [
                {"status": "completed", "text": "Output"},
                {"status": "failed", "text": "Denied"},
            ],
        )
        self.assertEqual(items[2]["category"], "edit")
        self.assertEqual(items[2]["result"]["status"], "rejected")
        self.assertEqual(items[3]["result"]["status"], "interrupted")
        self.assertEqual(
            [i["title"] for i in items[4:]], ["Context compacted", "Turn interrupted"]
        )
        earlier = self.extract("opencode", prevRev=result["rev"], maxTurns=10, **opts)
        self.assertFalse(earlier["hasEarlier"])
        self.assertEqual(earlier["messages"][-1], latest)
        self.assertNotIn("firstUser", earlier)
        self.assertTrue(self.extract("opencode", cwd="/", **opts)["noSession"])
        selected = self.extract("opencode", openCodeLaunchSession="child", **opts)
        self.assertEqual(selected["sessionId"], "child")
        switched = self.extract(
            "opencode",
            openCodeLaunchSession="child",
            fingerprint=["Interrupted"],
            **opts,
        )
        self.assertEqual(switched["sessionId"], "s")
        self.assertTrue(
            self.extract("opencode", openCodeLaunchSession="unresolved", **opts)[
                "noSession"
            ]
        )

    def test_opencode_shell_history_preserves_exit_state_and_output_pages(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        long = "なでしこ\n" * 3000
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                INSERT INTO session_v2 VALUES ('s','Main','/repo',1);
            """)
            records = [
                (
                    "shell",
                    {
                        "command": "echo a",
                        "status": "exited",
                        "exit": 0,
                        "output": {"output": long, "truncated": True},
                        "time": {"completed": 502},
                    },
                ),
                (
                    "shell",
                    {
                        "command": "false",
                        "status": "exited",
                        "exit": 1,
                        "output": {"output": ""},
                    },
                ),
                ("shell", {"status": "running"}),
                ("user", {"text": "!echo literal"}),
                ("assistant", {"content": [{"type": "text", "text": "echo reply"}]}),
                ("shell", {"command": "sleep 15", "status": "killed"}),
                ("shell", {"command": "sleep 30", "status": "running"}),
            ]
            for i, (kind, data) in enumerate(records):
                db.execute(
                    "INSERT INTO session_message VALUES (?, 's', ?, ?, ?, ?)",
                    (str(i), kind, i, i, json.dumps(data)),
                )
            db.commit()
        data = self.extract("opencode")
        messages = data["messages"]
        self.assertEqual(
            [m["text"] for m in messages[::2]],
            ["$ echo a", "$ false", "!echo literal", "$ sleep 15", "$ sleep 30"],
        )
        self.assertEqual(
            messages[5]["blocks"], [{"kind": "markdown", "text": "echo reply"}]
        )
        first, failed, killed, running = [
            messages[i]["blocks"][0]["items"][0] for i in (1, 3, 7, 9)
        ]
        self.assertEqual(first["title"], "Shell command · output truncated")
        self.assertEqual(first["result"]["status"], "completed")
        self.assertEqual(messages[1]["durationMs"], 502)
        self.assertEqual(failed["title"], "Shell command · exit 1")
        self.assertEqual(failed["result"]["status"], "failed")
        self.assertEqual(killed["result"]["status"], "interrupted")
        self.assertEqual(running["result"]["status"], "running")
        self.assertIsNone(messages[9]["timestamp"])
        self.assertNotIn("durationMs", messages[9])
        page = self.extract("opencode", maxTurns=2)
        self.assertEqual(page["messages"], messages[-2:])
        self.assertEqual(page["firstUser"]["text"], "$ echo a")
        out = self.extract(
            "opencode",
            outputPage={
                "sessionId": "s",
                "messageId": messages[1]["id"],
                "block": 0,
                "item": 0,
                "ref": first["result"]["ref"],
                "offset": 4096,
            },
        )
        self.assertTrue(out["ok"])
        self.assertIn("なでしこ", out["outputPage"]["text"])

    def test_opencode_staged_undo_hides_persisted_turns_until_redo(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        for v2 in (False, True):
            with (
                self.subTest(v2=v2),
                closing(sqlite3.connect(folder / f"undo-{v2}.db")) as db,
            ):
                table = "session_v2" if v2 else "session"
                db.execute(
                    f"CREATE TABLE {table} (id, title, directory, time_updated, revert)"
                )
                db.execute(
                    f"INSERT INTO {table} VALUES ('s', 'Chat', '/repo', 1, NULL)"
                )
                db.execute(
                    f"INSERT INTO {table} VALUES ('other', 'Sibling', '/repo', 2, NULL)"
                )
                if v2:
                    db.execute(
                        "CREATE TABLE session_message (id, session_id, type, seq, time_created, data)"
                    )
                    db.execute(
                        "CREATE TABLE session_part (message_id, session_id, ordinal, data)"
                    )
                    # Migrated databases can retain the same session's pre-undo v1 records.
                    db.executescript("""CREATE TABLE session (id, title, directory, time_updated);
                        CREATE TABLE message (id, session_id, time_created, data);
                        CREATE TABLE part (id, message_id, time_created, data);
                        INSERT INTO session VALUES ('s','Old copy','/repo',1);
                        INSERT INTO message VALUES ('b','s',1,'{"role":"user"}');
                        INSERT INTO part VALUES ('p','b',1,'{"type":"text","text":"Reverted prompt"}');""")
                else:
                    db.execute(
                        "CREATE TABLE message (id, session_id, time_created, data)"
                    )
                    db.execute("CREATE TABLE part (id, message_id, time_created, data)")
                # IDs are not compared lexically in v2. V1 uses id to break a timestamp tie.
                dropped = "long reverted output " * 100
                tool = {
                    "type": "tool",
                    "name": "read",
                    "tool": "read",
                    "state": {
                        "status": "completed",
                        "output": dropped,
                        "content": [{"type": "text", "text": dropped}],
                    },
                }
                for seq, (mid, kind, text) in enumerate(
                    [
                        ("z", "user", "Keep this prompt"),
                        ("a", "assistant", "Keep this reply"),
                        ("b", "user", "Reverted prompt"),
                        ("c", "assistant", None),
                    ]
                ):
                    part = {"type": "text", "text": text} if text else tool
                    if v2:
                        data = {"text": text} if kind == "user" else {"content": []}
                        db.execute(
                            "INSERT INTO session_message VALUES (?,'s',?,?,?,?)",
                            (mid, kind, seq, 10 - seq, json.dumps(data)),
                        )
                        if kind == "assistant":
                            db.execute(
                                "INSERT INTO session_part VALUES (?,'s',0,?)",
                                (mid, json.dumps(part)),
                            )
                    else:
                        db.execute(
                            "INSERT INTO message VALUES (?,'s',?,?)",
                            (mid, min(seq, 1), json.dumps({"role": kind})),
                        )
                        db.execute(
                            "INSERT INTO part VALUES (?,?,0,?)",
                            (mid, mid, json.dumps(part)),
                        )
                db.commit()
                env = {"OPENCODE_DB": f"undo-{v2}.db"}

                def read(*, env=env, **opts):
                    return self.extract(
                        "opencode", selectedSessionId="s", env=env, **opts
                    )

                before = read()
                last = before["messages"][-1]
                ref = last["blocks"][0]["items"][0]["result"]["ref"]
                output = {
                    "sessionId": "s",
                    "messageId": last["id"],
                    "block": 0,
                    "item": 0,
                    "ref": ref,
                    "offset": 0,
                }
                self.assertTrue(read(outputPage=output)["ok"])

                def stage(mid, *, table=table):
                    db.execute(
                        f"UPDATE {table} SET revert=? WHERE id='s'",
                        (json.dumps({"messageID": mid}) if mid else None,),
                    )
                    db.commit()

                stage("b")
                undone = read(prevRev=before["rev"])
                self.assertEqual([m["id"] for m in undone["messages"]], ["u-z", "a-a"])
                self.assertEqual(read(maxTurns=1)["firstUser"]["id"], "u-z")
                self.assertTrue(
                    read(searchHistory={"query": "reverted", "before": "a-c"})[
                        "searchChanged"
                    ]
                )
                self.assertFalse(read(outputPage=output)["ok"])
                for hidden in ("Reverted prompt", "long reverted output"):
                    self.assertTrue(
                        self.extract("opencode", env=env, fingerprint=[hidden])[
                            "noSession"
                        ]
                    )
                self.assertEqual(
                    self.extract("opencode", env=env, fingerprint=["Keep this reply"])[
                        "sessionId"
                    ],
                    "s",
                )
                stage("z")
                self.assertEqual(read(maxTurns=1)["messages"], [])
                stage(None)
                self.assertEqual(
                    read(prevRev=undone["rev"])["messages"], before["messages"]
                )
                self.assertTrue(read(outputPage=output)["ok"])

    def test_opencode_streamed_parts_select_the_session_and_refresh_current_and_earlier_history(
        self,
    ):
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
                PRAGMA wal_checkpoint(TRUNCATE);
                UPDATE session_part SET data='{"type":"text","text":"stream marker A"}' WHERE ordinal=1;
                PRAGMA wal_checkpoint(RESTART);
            """)
            request = {"fingerprint": ["stream marker"]}
            first = self.extract("opencode", **request)
            self.assertEqual(first["sessionId"], "s")
            self.assertEqual(
                [b["kind"] for b in first["messages"][1]["blocks"]],
                ["activities", "markdown"],
            )
            self.assertEqual(
                first["messages"][1]["blocks"][1]["text"], "stream marker A"
            )
            opts = {**request}
            paths = self.watch_session("opencode", first, opts)
            wal = folder / "opencode.db-wal"
            self.assertIn(str(wal), paths)
            before = wal.stat()
            db.execute(
                "UPDATE session_part SET data=? WHERE ordinal=1",
                (json.dumps({"type": "text", "text": "stream marker complete"}),),
            )
            db.commit()
            # Committed frames can change after the last observable WAL write.
            self.assertEqual(wal.stat().st_size, before.st_size)
            os.utime(wal, ns=(before.st_atime_ns, before.st_mtime_ns))
            second = self.extract("opencode", **opts)
            self.assertFalse(second.get("idle"))
            self.assertEqual(
                second["messages"][1]["blocks"][1]["text"], "stream marker complete"
            )
            archive = self.extract(
                "opencode",
                searchHistory={"query": "complete", "before": "u-last"},
                **request,
            )
            self.assertEqual([m["id"] for m in archive["messages"]], ["a-a"])
            self.assertEqual(archive["matchContext"]["a-a"]["text"], "Question")

    def test_opencode_uses_the_last_visible_question_to_resolve_identical_replies(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated, revert);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session (id, title, directory, time_updated);
                CREATE TABLE message (id, session_id, time_created, data);
                CREATE TABLE part (id, message_id, time_created, data);
                INSERT INTO session_v2 VALUES ('s','One','/repo',1,'{"messageID":"hidden"}');
                INSERT INTO session_message VALUES
                    ('u','s','user',0,1,'{"text":"QA-882 新規セッション"}'),
                    ('a','s','assistant',1,2,'{"content":[{"type":"text","text":"And a second item"}]}'),
                    ('hidden','s','user',2,3,'{"text":"別の質問"}');
                INSERT INTO session VALUES ('other','Two','/repo',5);
                INSERT INTO message VALUES ('u2','other',4,'{"role":"user"}'), ('a2','other',5,'{"role":"assistant"}');
                INSERT INTO part VALUES ('p','u2',4,'{"type":"text","text":"別の質問"}'),
                    ('r','a2',5,'{"type":"text","text":"And a second item"}');
            """)
        opts = {"fingerprint": ["- And a second item"], "prevSessionId": "other"}
        ambiguous = self.extract("opencode", **opts)
        self.assertTrue(ambiguous["noSession"])
        self.assertTrue(ambiguous["ambiguous"])
        for title, expected in [("One", "s"), ("Tw…", "other")]:
            self.assertEqual(
                self.extract("opencode", openCodeTitle=title, **opts)["sessionId"],
                expected,
            )
        self.assertTrue(
            self.extract("opencode", openCodeTitle="Stale title", **opts)["ambiguous"]
        )
        for hint, expected in [("QA-882 新規\nセッション", "s"), ("別の質問", "other")]:
            found = self.extract("opencode", conversationHint=hint, **opts)
            self.assertEqual(found["sessionId"], expected)
        self.assertTrue(
            self.extract("opencode", conversationHint="not visible", **opts)[
                "noSession"
            ]
        )

    def test_opencode_scroll_matches_visible_questions_in_order_beyond_the_latest_six_rows(
        self,
    ):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated, revert);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session (id, title, directory, time_updated);
                CREATE TABLE message (id, session_id, time_created, data);
                CREATE TABLE part (id, message_id, time_created, data);
                INSERT INTO session_v2 VALUES ('s','Shared','/repo',1,'{"messageID":"hidden"}');
                INSERT INTO session_message VALUES
                    ('u','s','user',0,1,'{"text":"Earlier question"}'),
                    ('u2','s','user',1,2,'{"text":"再開後の質問"}'),
                    ('hidden','s','user',20,22,'{"text":"staged"}');
                INSERT INTO session VALUES ('other','Shared','/repo',5);
                INSERT INTO message VALUES ('a','other',3,'{"role":"user"}'), ('b','other',4,'{"role":"user"}'),
                    ('c','other',5,'{"role":"assistant"}');
                INSERT INTO part VALUES ('one','a',3,'{"type":"text","text":"再開後の質問"}'),
                    ('two','b',4,'{"type":"text","text":"Earlier question"}'),
                    ('answer','c',5,'{"type":"text","text":"Identical reply"}');
            """)
            for i in range(2, 12):
                db.execute(
                    "INSERT INTO session_message VALUES (?, 's', 'user', ?, ?, ?)",
                    (f"q{i}", i, i + 1, json.dumps({"text": f"later {i}"})),
                )
            db.commit()

        def lookup(*questions):
            return self.extract(
                "opencode",
                createdMs=20000000,
                openCodeHistory=list(questions),
                openCodeTitle="Shared",
                conversationHint=questions[-1] if questions else None,
                fingerprint=["Identical reply"],
            )

        self.assertEqual(lookup("Earlier question", "再開後\nの質問")["sessionId"], "s")
        self.assertEqual(
            lookup("再開後の質問", "Earlier question")["sessionId"], "other"
        )
        for prompts in [[], ["再開後の質問"], ["Earlier question"] * 2, ["staged"]]:
            self.assertTrue(lookup(*prompts)["ambiguous"], prompts)

    def test_opencode_stream_and_final_rows_disambiguate_identical_prefixes(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session_part (message_id, session_id, ordinal, data);
                INSERT INTO session_v2 VALUES ('s','One','/repo',1), ('long','Two','/repo',2), ('short','Three','/repo',3);
                INSERT INTO session_message VALUES
                    ('u','s','user',1,1,'{"text":"QA interrupted"}'),
                    ('a','s','assistant',2,2,'{"content":[]}'),
                    ('u2','long','user',1,3,'{"text":"Full reply"}'),
                    ('a2','long','assistant',2,4,'{"content":[]}'),
                    ('u3','short','user',1,5,'{"text":"Other prompt"}'),
                    ('a3','short','assistant',2,6,'{"content":[]}');
                INSERT INTO session_part VALUES
                    ('a','s',0,'{"type":"text","text":""}'),
                    ('a2','long',0,'{"type":"text","text":"Streaming 18. Streaming 19. Streaming 20."}'),
                    ('a3','short',0,'{"type":"text","text":"Streaming 18. Streaming 19."}');
            """)
            active = self.extract(
                "opencode",
                conversationHint="QA interrupted",
                openCodeStreaming=True,
                fingerprint=["Streaming 20"],
            )
            self.assertEqual(active["sessionId"], "s")
            db.execute(
                """UPDATE session_message SET data='{"error":{"type":"aborted"}}' WHERE id='a'"""
            )
            db.execute(
                """UPDATE session_part SET data='{"type":"text","text":"Streaming 18. **Streaming 19**."}' WHERE message_id='a'"""
            )
            db.commit()
        opts = {"fingerprint": ["Streaming 19", "Streaming 18"]}
        self.assertTrue(
            self.extract("opencode", openCodeTitle="T…", **opts)["ambiguous"]
        )
        self.assertTrue(self.extract("opencode", **opts)["noSession"])
        for interrupted, expected in [(True, "s"), (False, "short")]:
            result = self.extract(
                "opencode",
                openCodeEnd={"tail": "Streaming 19", "interrupted": interrupted},
                **opts,
            )
            self.assertEqual(result["sessionId"], expected)
            joined = self.extract(
                "opencode",
                openCodeEnd={
                    "tail": "Streaming 18.              Streaming 19.",
                    "interrupted": interrupted,
                },
                fingerprint=["Streaming 17.              Streaming 18."],
            )
            self.assertEqual(joined["sessionId"], expected)
            if interrupted:
                self.assertEqual(
                    result["messages"][-1]["blocks"][-1]["items"][0]["title"],
                    "Turn interrupted",
                )
        self.assertTrue(
            self.extract(
                "opencode",
                openCodeEnd={"tail": "Streaming 18", "interrupted": False},
                **opts,
            )["noSession"]
        )

    def test_opencode_matches_screen_text_rendered_from_markdown(self):
        folder = self.home / ".local/share/opencode"
        folder.mkdir(parents=True)
        with closing(sqlite3.connect(folder / "opencode.db")) as db:
            db.executescript("""
                CREATE TABLE session_v2 (id, title, directory, time_updated);
                CREATE TABLE session_message (id, session_id, type, seq, time_created, data);
                CREATE TABLE session_part (message_id, session_id, ordinal, data);
                INSERT INTO session_v2 VALUES ('s','One','/repo',1), ('other','Two','/repo',2);
                INSERT INTO session_message VALUES ('a','s','assistant',0,1,'{"content":[]}'),
                    ('b','other','assistant',0,2,'{"content":[]}');
            """)
            db.execute(
                "INSERT INTO session_part VALUES ('a','s',0,?)",
                (
                    json.dumps(
                        {
                            "type": "text",
                            "text": "Checks:\n- `vitest run --project node`: **37 files / 418 tests PASS**",
                        }
                    ),
                ),
            )
            db.execute(
                "INSERT INTO session_part VALUES ('b','other',0,?)",
                (json.dumps({"type": "text", "text": "Another conversation"}),),
            )
            db.commit()
        found = self.extract(
            "opencode",
            fingerprint=["- vitest run --project node: 37 files / 418 tests PASS"],
        )
        self.assertEqual(found["sessionId"], "s")

    def test_pi_shell_commands_keep_output_status_and_context_choice(self):
        def shell(command, output, **kwargs):
            return {
                "type": "message",
                "message": {
                    "role": "bashExecution",
                    "command": command,
                    "output": output,
                    **kwargs,
                },
            }

        entries = [shell("printf 桜", "\x1b[32m桜\x1b[0m", exitCode=0)]
        log = self.pi_file("shell.jsonl", entries)
        self.pi_file("other.jsonl", [shell("printf 桜", "別の出力", exitCode=0)])
        result = self.extract("pi", piRecent=["printf桜", "桜"])
        self.assertEqual(result.get("sessionId"), log.name)
        initial = result["messages"]
        self.assertEqual(initial[0]["text"], "!printf 桜")
        self.assertEqual(
            initial[1]["blocks"][0]["items"][0]["result"],
            {"text": "桜", "status": "completed"},
        )
        append = [
            shell("false", "failure", excludeFromContext=True, exitCode=1),
            shell("sleep 50", "", cancelled=True),
            shell("seq 900", "1\n" * 900, truncated=True, exitCode=0),
            shell("true", "", exitCode=0),
        ]
        with log.open("a") as stream:
            for e in append:
                stream.write(json.dumps(e) + "\n")
        messages = self.extract("pi", selectedSessionId=log.name)["messages"]
        self.assertEqual(messages[:2], initial)
        self.assertEqual(
            [m["text"] for m in messages[2::2]],
            ["!!false", "!sleep 50", "!seq 900", "!true"],
        )
        failed, stopped, large, empty = [
            m["blocks"][0]["items"][0] for m in messages[3::2]
        ]
        self.assertIn("exit 1", failed["title"])
        self.assertIn("excluded from context", failed["title"])
        self.assertEqual(failed["result"], {"status": "failed", "text": "failure"})
        self.assertEqual(stopped["result"]["status"], "interrupted")
        self.assertIn("truncated", large["title"])
        self.assertIn("ref", large["result"])
        self.assertEqual(empty["result"], {"text": "", "status": "completed"})
        cold = self.pi_file("cold-shell.jsonl", [*entries, *append])
        self.assertEqual(
            self.extract("pi", selectedSessionId=cold.name)["messages"], messages
        )
        self.assertTrue(self.extract("pi", piRecent=["true"])["noSession"])

    def test_pi_shell_expansion_compares_the_visible_tail_and_the_command_if_present(
        self,
    ):
        rows = [str(i) for i in range(1, 1701)]

        def session(name, cmd, values, code=0, **fields):
            return self.pi_file(
                name,
                [
                    {
                        "type": "message",
                        "message": {
                            "role": "bashExecution",
                            "command": cmd,
                            "output": "\n".join(values) + "\n",
                            "exitCode": code,
                            **fields,
                        },
                    }
                ],
            )

        log = session("compact.jsonl", "seq 1 1700", rows)
        session("other.jsonl", "seq 1 1699", rows[:-1])
        compact = ["earlier", "seq11700", *rows[-19:], "1681morelinesctrlotoexpand"]
        expanded = [*rows[-22:], "ctrlotocollapse", "tooloutputexpanded"]
        for screen in [
            compact,
            [*compact[:-1], "1681morelinesctrloto", "expand"],
            expanded,
            [*expanded[:-2], "ctrloto", "collapse", "tooloutputexpanded"],
        ]:
            self.assertEqual(
                self.extract("pi", piRecent=screen).get("sessionId"), log.name
            )
        session("same.jsonl", "seq 1700", rows)
        self.assertTrue(self.extract("pi", piRecent=expanded)["noSession"])
        self.assertEqual(
            self.extract("pi", piRecent=compact).get("sessionId"), log.name
        )
        self.assertTrue(
            self.extract("pi", piRecent=["different", *compact[2:]])["noSession"]
        )
        failed = session("fail.jsonl", "seq 1 829 && false", rows[:829], 1)
        failed_screen = [
            "seq1829false",
            *rows[810:829],
            "810morelinesctrlotoexpand",
            "exit1",
        ]
        self.assertEqual(
            self.extract("pi", piRecent=failed_screen).get("sessionId"), failed.name
        )
        self.assertTrue(self.extract("pi", piRecent=failed_screen[:-1])["noSession"])
        truncated = session(
            "large.jsonl",
            "seq 20000",
            rows,
            truncated=True,
            fullOutputPath="/tmp/pi-bash-d41ce15439593837.log",
        )
        prefix = [
            *rows[-19:],
            "1980morelinesctrlotoexpand",
            "outputtruncatedfulloutputtmppibash",
        ]
        selected = self.extract("pi", piRecent=[*prefix, "d41ce15439593837log"])
        self.assertEqual(selected.get("sessionId"), truncated.name)
        item = selected["messages"][-1]["blocks"][0]["items"][0]
        self.assertIn("/tmp/pi-bash-d41ce15439593837.log", item["detail"])
        self.assertTrue(
            self.extract("pi", piRecent=[*prefix, "anotherfilelog"])["noSession"]
        )

    def test_pi_records_a_concurrent_command_after_a_later_prompt_and_answer(self):
        self.pi_file(
            "other.jsonl",
            [
                {
                    "type": "message",
                    "message": {"role": "user", "content": "a different log"},
                }
            ],
        )
        rows = [
            {"type": "message", "message": {"role": role, "content": text}}
            for role, text in [("user", "お昼は？"), ("assistant", "カレーです。")]
        ]
        shell = {
            "type": "message",
            "message": {
                "role": "bashExecution",
                "command": "sleep 32",
                "cancelled": True,
            },
        }
        active = self.pi_file("active.jsonl", [*rows, shell])
        for shown in [
            ["sleep32", "cancelled", "お昼は", "カレーです"],
            ["sleep", "32", "cancelled", "お昼は", "カレーです"],
            ["お昼は", "カレーです", "sleep32", "cancelled"],
        ]:
            result = self.extract("pi", piRecent=shown)
            self.assertEqual(result.get("sessionId"), active.name)
            self.assertEqual(result["messages"][-2]["text"], "!sleep 32")
        for shown in [
            ["お昼は", "カレーです", "anothercommand"],
            ["oversleep", "32", "cancelled", "お昼は", "カレーです"],
            ["sleep", "321", "cancelled", "お昼は", "カレーです"],
        ]:
            self.assertTrue(self.extract("pi", piRecent=shown)["noSession"])

    def test_pi_tool_result_is_attached_to_assistant(self):
        folder = self.home / ".pi/agent/sessions/--repo--"
        folder.mkdir(parents=True)
        records = [
            {
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "toolCall",
                            "id": "pi-call",
                            "name": "bash",
                            "arguments": {"command": "ls"},
                        }
                    ],
                },
            },
            {
                "type": "message",
                "message": {
                    "role": "toolResult",
                    "toolCallId": "pi-call",
                    "isError": False,
                    "content": [{"type": "text", "text": "README.md"}],
                },
            },
        ]
        (folder / "pi.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        items = self.extract("pi")["messages"][0]["blocks"][0]["items"]
        self.assertEqual(items[0]["category"], "command")
        self.assertEqual(
            items[0]["result"], {"status": "returned", "text": "README.md"}
        )

    def pi_file(self, filename, entries, cwd="/repo", directory=None, parent=None):
        directory = directory or self.home / ".pi/agent/sessions/--repo--"
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / filename
        header = {"type": "session", "version": 3, "id": filename, "cwd": cwd}
        if parent:
            header["parentSession"] = str(parent)
        path.write_text(
            "".join(
                json.dumps(e, ensure_ascii=False) + "\n" for e in [header, *entries]
            ),
            encoding="utf8",
        )
        return path

    def watch_session(self, agent, initial, opts):
        opts.update(
            prevSessionId=initial["sessionId"],
            prevSessionPath=initial["sessionPath"],
            prevRev=initial["rev"],
            watch={"paths": [initial["sessionPath"], initial["sessionDir"]]},
        )
        for _ in range(2):
            seen = self.extract(agent, **opts)
            self.assertTrue(seen["unchanged"])
            opts["watch"] = {"paths": seen["watchPaths"], "sig": seen["watchSig"]}
            if seen["watchSig"]:
                break
        self.assertTrue(seen["watchSig"])
        self.assertTrue(self.extract(agent, **opts)["idle"])
        return seen["watchPaths"]

    def test_pi_progress_reads_only_this_branch_and_polls_extension_files_between_turns(
        self,
    ):
        goal_dir = self.home / "custom-goals"
        goal_dir.mkdir()

        def goal_file(goal_id, objective):
            path = goal_dir / f"active_goal_20260101_{goal_id}.md"
            value = {
                "id": goal_id,
                "objective": objective,
                "status": "active",
                "currentTaskId": "s",
                "taskList": {
                    "tasks": [
                        {
                            "id": "t",
                            "title": "Implement",
                            "status": "complete",
                            "subtasks": [
                                {"id": "s", "title": "Verify", "status": "pending"}
                            ],
                        }
                    ]
                },
            }
            path.write_text(json.dumps(value) + "\n# Goal Prompt\n")
            return path, value

        selected, goal = goal_file("mine", "Selected objective")
        goal_file("other", "Unrelated objective")
        focus = {"type": "custom", "customType": "pi-goal-focus"}
        entries = [
            {
                **focus,
                "id": "a",
                "parentId": None,
                "data": {"focusedGoalId": "mine", "storageRoot": str(goal_dir)},
            },
            {
                **focus,
                "id": "b",
                "parentId": "a",
                "data": {"focusedGoalId": "other", "storageRoot": str(goal_dir)},
            },
            {
                "id": "c",
                "parentId": "a",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "toolCall",
                            "name": "subagent",
                            "id": "call-id",
                            "arguments": {},
                        }
                    ],
                },
            },
        ]
        session = self.pi_file("chat.jsonl", entries)
        temp = self.home / "extension"
        runs = temp / "async-subagent-runs"
        markers = runs / ".active-runs/tool-calls/call-id"
        markers.mkdir(parents=True)
        for run, owner in [("one", str(session)), ("other", "unrelated")]:
            (markers / run).touch()
            (runs / run).mkdir()
            (runs / run / "status.json").write_text(
                json.dumps(
                    {
                        "sessionId": owner,
                        "steps": [
                            {
                                "agent": run,
                                "status": "running",
                                "progressText": "Checking output",
                            }
                        ],
                    }
                )
            )
        opts = {"env": {"PI_SUBAGENTS_TEMP_ROOT": str(temp)}}
        initial = self.extract("pi", **opts)
        progress = initial["progress"]
        self.assertEqual(
            [(m["name"], m["status"]) for m in progress["members"]],
            [("one", "running")],
        )
        self.assertEqual(
            (
                progress["goal"]["objective"],
                progress["goal"]["current"],
                progress["goal"]["done"],
            ),
            ("Selected objective", "Verify", 1),
        )
        opts.update(
            prevRev=initial["rev"],
            progressRev=initial["progressRev"],
            progressSource=initial["progressSource"],
        )
        self.assertNotIn("progress", self.extract("pi", **opts))
        paths = self.watch_session("pi", initial, opts)
        self.assertIn(str(selected), paths)
        self.assertIn(str(markers), paths)
        self.assertIn(str(runs / "one/status.json"), paths)
        goal["status"] = "blocked"
        goal["pauseReason"] = "Waiting on verification"
        selected.write_text(json.dumps(goal))
        updated = self.extract("pi", **opts)
        self.assertTrue(updated["unchanged"])
        self.assertEqual(updated["progress"]["goal"]["status"], "blocked")
        opts["watch"]["sig"] = updated["watchSig"]
        opts["progressRev"] = updated["progressRev"]
        self.assertTrue(self.extract("pi", **opts)["idle"])
        (runs / "one/status.json").write_text("partial json")
        self.assertEqual(self.extract("pi", **opts)["progress"]["members"], [])
        self.pi_file(
            "chat.jsonl",
            [
                *entries,
                {**focus, "id": "d", "parentId": "c", "data": {"focusedGoalId": None}},
            ],
        )
        self.assertIsNone(self.extract("pi", **opts)["progress"]["goal"])

    def test_codex_goal_and_spawn_edges_are_scoped_and_refresh_without_rollout_writes(
        self,
    ):
        thread, other = str(uuid4()), str(uuid4())
        self.rollout(thread, "Parent chat")
        base = self.home / ".codex"
        with closing(sqlite3.connect(base / "goals_1.sqlite")) as con:
            con.execute(
                "CREATE TABLE thread_goals(thread_id,objective,status,token_budget,tokens_used)"
            )
            con.executemany(
                "INSERT INTO thread_goals VALUES(?,?,?,100,12)",
                [(thread, "Selected", "active"), (other, "Unrelated", "blocked")],
            )
            con.commit()
        with closing(sqlite3.connect(base / "state_5.sqlite")) as con:
            con.execute("CREATE TABLE threads(id,agent_nickname,agent_role,updated_at)")
            con.execute(
                "CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status)"
            )
            con.execute("INSERT INTO threads VALUES('child','Mira','reviewer',1)")
            con.execute(
                "INSERT INTO thread_spawn_edges VALUES(?,'child','open')", (thread,)
            )
            con.commit()
        initial = self.extract("codex")
        self.assertEqual(initial["progress"]["goal"]["objective"], "Selected")
        self.assertEqual(
            initial["progress"]["members"],
            [{"name": "Mira", "detail": "reviewer", "status": "open"}],
        )
        opts = {}
        paths = self.watch_session("codex", initial, opts)
        for db in ("goals_1.sqlite", "state_5.sqlite"):
            self.assertIn(str(base / db), paths)
            self.assertIn(str(base / db) + "-wal", paths)
        with closing(sqlite3.connect(base / "goals_1.sqlite")) as con:
            con.execute("DELETE FROM thread_goals WHERE thread_id=?", (thread,))
            con.commit()
        updated = self.extract("codex", **opts)
        self.assertTrue(updated["unchanged"])
        self.assertIsNone(updated["progress"]["goal"])

    def test_pi_follows_only_persisted_branch_with_current_settings_and_notices(self):
        self.pi_file(
            "branches.jsonl",
            [
                {
                    "id": "u",
                    "parentId": None,
                    "type": "message",
                    "message": {
                        "role": "user",
                        "content": [{"type": "image", "data": "never serialize media"}],
                    },
                },
                {
                    "id": "a",
                    "parentId": "u",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "model": "old",
                        "provider": "provider-a",
                        "content": [{"type": "text", "text": "回答"}],
                    },
                },
                {
                    "id": "alt",
                    "parentId": "a",
                    "type": "message",
                    "message": {"role": "user", "content": "discarded branch"},
                },
                {
                    "id": "other",
                    "parentId": "alt",
                    "type": "thinking_level_change",
                    "thinkingLevel": "minimal",
                },
                {
                    "id": "shown",
                    "parentId": "a",
                    "type": "custom_message",
                    "display": True,
                    "customType": "Review",
                    "content": [
                        {"type": "text", "text": "保存済み"},
                        {"type": "image", "data": "never serialize media"},
                    ],
                },
                {
                    "id": "hidden",
                    "parentId": "shown",
                    "type": "custom_message",
                    "display": False,
                    "content": "hidden message",
                },
                {
                    "id": "system",
                    "parentId": "hidden",
                    "type": "custom",
                    "customType": "internal",
                    "data": "hidden data",
                },
                {
                    "id": "m",
                    "parentId": "system",
                    "type": "model_change",
                    "provider": "provider-b",
                    "modelId": "org/next",
                },
                {
                    "id": "level",
                    "parentId": "m",
                    "type": "thinking_level_change",
                    "thinkingLevel": "high",
                },
            ],
        )
        result = self.extract("pi")
        self.assertEqual(
            [result[k] for k in ("model", "modelId", "provider", "thinkingLevel")],
            ["org/next • high", "org/next", "provider-b", "high"],
        )
        self.assertEqual(len(result["messages"]), 2)
        self.assertEqual(result["messages"][0]["attachments"], 1)
        self.assertEqual(result["messages"][1]["model"], "old")
        reply, activity = result["messages"][1]["blocks"]
        self.assertEqual(reply["text"], "回答")
        self.assertEqual(
            activity["items"],
            [{"kind": "notice", "title": "Review", "detail": "保存済み"}],
        )
        for excluded in [
            "discarded",
            "never serialize",
            "hidden message",
            "hidden data",
        ]:
            self.assertNotIn(excluded, json.dumps(result))

    def test_pi_rendered_evidence_beats_mtime_and_rejects_ambiguous_siblings(self):
        def user(content):
            return [
                {
                    "id": "u",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": content},
                }
            ]

        text = "Selected **unique** screen `evidence` with punctuation intact"
        self.pi_file("visible.jsonl", user(text))
        self.pi_file("newer.jsonl", user("Unrelated conversation"))
        screen = ["selecteduniquescreenevidencewithpunctuationintact"]
        selected = self.extract("pi", piScreen=screen)
        self.assertEqual(selected["sessionId"], "visible.jsonl")
        self.assertTrue(
            self.extract("pi", piScreen=screen, prevRev=selected["rev"])["unchanged"]
        )
        redrawn = self.extract(
            "pi",
            piScreen=[*screen, "anewterminalactivityindicator"],
            prevRev=selected["rev"],
        )
        self.assertTrue(redrawn["unchanged"])
        self.assertNotEqual(redrawn["rev"], selected["rev"])
        self.assertFalse(
            self.extract("pi", piScreen=screen, prevRev=selected["rev"], maxTurns=80)[
                "unchanged"
            ]
        )
        self.pi_file("sibling.jsonl", user(text))
        self.assertTrue(
            self.extract("pi", piScreen=screen, prevRev=selected["rev"])["noSession"]
        )
        self.assertTrue(
            self.extract("pi", piScreen=["unrelatedbutlongenough"])["noSession"]
        )
        self.assertEqual(
            self.extract("pi", selectedSessionId="newer.jsonl")["sessionId"],
            "newer.jsonl",
        )

    def test_pi_matches_lowercase_expansions_before_discarding_combining_marks(self):
        sample = "istanbulontheroutefromkyotoqa813813813"

        def put(name, text):
            return self.pi_file(
                name,
                [{"type": "message", "message": {"role": "user", "content": text}}],
            )

        active = put("upper.jsonl", "İSTANBULontheroutefromkyotoqa813813813")
        put("other.jsonl", "Other session")
        for previous in [None, str(active)]:
            found = self.extract("pi", piScreen=[sample], prevSessionPath=previous)
            self.assertEqual(found.get("sessionId"), active.name)
        plain = put("lower.jsonl", sample)
        for previous in [str(active), str(plain)]:
            self.assertTrue(
                self.extract("pi", piScreen=[sample], prevSessionPath=previous).get(
                    "noSession"
                )
            )

    def test_pi_short_turn_requires_both_messages_in_order_and_a_unique_log(self):
        def turn(question, reply):
            return [
                {
                    "type": "message",
                    "id": "u",
                    "parentId": None,
                    "message": {
                        "role": "user",
                        "content": [{"type": "text", "text": question}],
                    },
                },
                {
                    "type": "message",
                    "id": "a",
                    "parentId": "u",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": reply}],
                    },
                },
            ]

        visible = turn("最初の質問", "**はい**、動いています。\n\n- 正常です")
        self.pi_file("visible.jsonl", visible)
        self.pi_file(
            "other.jsonl", turn("別の質問", "はい、動いています。\n\n- 正常です")
        )
        recent = ["最初の質問", "はい動いています", "正常です", "resumedsession"]
        result = self.extract("pi", piRecent=recent)
        self.assertEqual(result["sessionId"], "visible.jsonl")
        wrapped = ["earlier", "最初", "の", "質問", *recent[1:]]
        self.assertEqual(
            self.extract("pi", piRecent=wrapped)["sessionId"], "visible.jsonl"
        )
        for invalid in [
            recent[1:],
            recent[:2],
            recent[::-1],
            [recent[0], "different", *recent[1:]],
            ["最初", "の", "質問はい", "動いています", "正常です"],
            ["他の最初", "の質問", *recent[1:]],
            ["最初", "の質問", "はい動いています", "正常ですか"],
        ]:
            self.assertTrue(
                self.extract("pi", piRecent=invalid, prevRev=result["rev"])["noSession"]
            )
        self.pi_file("sibling.jsonl", visible)
        self.assertTrue(self.extract("pi", piRecent=recent)["noSession"])
        self.assertTrue(self.extract("pi", piRecent=wrapped)["noSession"])

    def test_pi_matches_a_full_multiline_prompt_and_reply_across_fenced_code(self):
        prompt = "Pythonの例\n```python\n@test\ndef example():\n    pass\n```\n次に @README.md"
        reply = "Demo reply for **" + prompt + "**.\n\n- One\n- Two"
        for name, question in [("active", prompt), ("other", "違う質問")]:
            self.pi_file(
                name + ".jsonl",
                [
                    {"type": "message", "message": {"role": role, "content": text}}
                    for role, text in [("user", question), ("assistant", reply)]
                ],
            )
        code = ["python", "test", "defexample", "pass", "次にreadmemd"]
        rows = ["pythonの例", *code, "demoreplyforpythonの例", *code, "one", "two"]
        self.assertEqual(self.extract("pi", piRecent=rows)["sessionId"], "active.jsonl")
        self.assertTrue(self.extract("pi", piRecent=rows[1:])["noSession"])

    def test_pi_matches_a_clipped_tail_of_many_short_rows_only_at_the_latest_reply(
        self,
    ):
        rows = [f"Streaming {i}" for i in range(35)]
        recent = [s.replace(" ", "").lower() for s in rows[-16:]]
        reply = "\n\n".join(rows)

        def turn(prompt, body):
            return [
                {"type": "message", "message": {"role": role, "content": text}}
                for role, text in [("user", prompt), ("assistant", body)]
            ]

        self.pi_file("old.jsonl", turn("Earlier", reply) + turn("Next", "Done"))
        self.pi_file("active.jsonl", turn("New", reply))
        self.assertEqual(
            self.extract("pi", piRecent=recent)["sessionId"], "active.jsonl"
        )
        warning = [
            "thisprojectisnottrustedprojectpiresourcesandpackagesareignoreduse",
            "trusttosaveatrustdecisionthenrestartpi",
        ]
        for suffix in [
            ["resumedsession"],
            ["clonedtonewsession"],
            ["forkedtonewsession"],
            [*warning, "resumedsession"],
        ]:
            resumed = self.extract("pi", piRecent=[*recent, *suffix], piResumed=True)
            self.assertEqual(resumed.get("sessionId"), "active.jsonl", suffix)
        for hidden in [
            recent[-2:],
            recent[:-1],
            [*recent, "later"],
            [*recent, "resumedsession"],
            ["different", *recent[1:]],
        ]:
            self.assertTrue(self.extract("pi", piRecent=hidden)["noSession"])
        self.pi_file("sibling.jsonl", turn("Other", reply))
        self.assertTrue(self.extract("pi", piRecent=recent)["noSession"])
        self.assertTrue(
            self.extract("pi", piResumed=True, piRecent=[*recent, "resumedsession"])[
                "noSession"
            ]
        )

    def test_pi_expanding_compaction_can_cover_every_distinguishing_message(self):
        tail = [f"section{n}notes" for n in range(16)]

        def log(name, label, summary):
            return self.pi_file(
                name,
                [
                    {"type": "message", "message": {"role": "user", "content": label}},
                    {
                        "type": "compaction",
                        "summary": label + "\n" + "\n".join(summary),
                    },
                ],
            )

        active = log("active.jsonl", "Selected project", tail)
        log("other.jsonl", "Other project", tail[:-1])
        self.assertEqual(
            self.extract("pi", piRecent=[*tail, "tooloutputexpanded"])["sessionId"],
            active.name,
        )
        log("copy.jsonl", "Another copy", tail)
        previous = {"prevSessionPath": str(active), "prevSessionId": active.name}
        for status in [
            "tooloutputexpanded",
            "tooloutputcollapsed",
            "thinkingblockshidden",
            "thinkingblocksvisible",
        ]:
            recent = [*tail, status]
            self.assertTrue(self.extract("pi", piRecent=recent)["noSession"])
            self.assertEqual(
                self.extract("pi", piRecent=recent, **previous)["sessionId"],
                active.name,
            )
            self.assertTrue(
                self.extract("pi", piRecent=recent, piResumed=True, **previous)[
                    "noSession"
                ]
            )
        for recent in [tail, ["tooloutputexpanded", *tail], [*tail, "unrelatednotice"]]:
            self.assertTrue(
                self.extract("pi", piRecent=recent, **previous)["noSession"]
            )

    def test_pi_clone_disambiguates_the_visible_turn_by_parent_only_after_a_clone(self):
        pair = [
            {
                "type": "message",
                "id": "q",
                "parentId": None,
                "message": {"role": "user", "content": "質問"},
            },
            {
                "type": "message",
                "id": "a",
                "parentId": "q",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "返答"}],
                },
            },
        ]
        original = self.pi_file("original.jsonl", pair)
        cloned = self.pi_file("copy.jsonl", pair, parent=original)
        screen = ["質問", "返答", "clonedtonewsession"]
        self.assertTrue(self.extract("pi", piRecent=screen).get("noSession"))
        opts = {"piResumed": True, "piRecent": screen}
        found = self.extract("pi", **opts)
        self.assertEqual(found.get("sessionId"), cloned.name)
        previous = {"prevSessionId": cloned.name, "prevSessionPath": str(cloned)}
        collapsed = ["質問", "返答", "tooloutputcollapsed"]
        self.assertEqual(
            self.extract("pi", piRecent=collapsed, **previous).get("sessionId"),
            cloned.name,
        )
        self.assertTrue(
            self.extract(
                "pi", piResumed=True, piRecent=["質問", "返答", "resumedsession"]
            ).get("noSession")
        )
        other = self.pi_file("second.jsonl", pair, parent=original)
        self.assertTrue(self.extract("pi", **opts).get("noSession"))
        self.assertEqual(
            self.extract("pi", selectedSessionId=other.name, **opts)["sessionId"],
            other.name,
        )
        next_pair = [
            {
                "type": "message",
                "id": "next",
                "parentId": "a",
                "message": {"role": "user", "content": "続き"},
            },
            {
                "type": "message",
                "id": "done",
                "parentId": "next",
                "message": {"role": "assistant", "content": "新しい結果"},
            },
        ]
        self.pi_file(other.name, pair + next_pair, parent=original)
        latest = [*collapsed, "続き", "新しい結果"]
        self.assertEqual(
            self.extract("pi", piRecent=latest, **previous).get("sessionId"),
            other.name,
        )
        self.pi_file("same.jsonl", pair + next_pair, parent=original)
        self.assertTrue(
            self.extract("pi", piRecent=latest, **previous).get("noSession")
        )

    def test_pi_cloning_a_copy_follows_its_child_and_refuses_identical_siblings(self):
        pair = [
            {"type": "message", "message": {"role": role, "content": value}}
            for role, value in [("user", "質問"), ("assistant", "回答")]
        ]
        parent = self.pi_file("parent.jsonl", pair)
        first = self.pi_file("first.jsonl", pair, parent=parent)
        second = self.pi_file("second.jsonl", pair, parent=first)
        screen = ["質問", "回答", "clonedtonewsession"]
        for previous in (None, first.name, second.name):
            result = self.extract(
                "pi", piResumed=True, piRecent=screen, lastResolvedSession=previous
            )
            self.assertEqual(result.get("sessionId"), second.name)
        self.pi_file("other.jsonl", pair, parent=first)
        self.assertTrue(
            self.extract("pi", piResumed=True, piRecent=screen).get("noSession")
        )

    def test_pi_fork_can_end_at_the_same_turn_as_a_parent_of_its_parent(self):
        pair = [
            {"type": "message", "message": {"role": role, "content": value}}
            for role, value in [("user", "質問"), ("assistant", "回答")]
        ]
        extra = [
            {"type": "message", "message": {"role": role, "content": value}}
            for role, value in [("user", "次の質問"), ("assistant", "続き")]
        ]
        root = self.pi_file("root.jsonl", pair)
        original = self.pi_file("original.jsonl", pair, parent=root)
        clone = self.pi_file("copy.jsonl", pair + extra, parent=original)
        fork = self.pi_file("fork.jsonl", pair, parent=clone)
        screen = ["質問", "回答", "forkedtonewsession"]
        opts = {"piResumed": True, "piRecent": screen}
        self.assertEqual(self.extract("pi", **opts).get("sessionId"), fork.name)
        self.assertTrue(self.extract("pi", piRecent=screen).get("noSession"))
        self.pi_file("other.jsonl", pair, parent=clone)
        self.assertTrue(self.extract("pi", **opts).get("noSession"))

    def test_pi_tree_stays_in_the_open_log_when_an_ancestor_ends_at_the_chosen_turn(
        self,
    ):
        rows = [
            {
                "type": "message",
                "id": str(i),
                "parentId": str(i - 1) if i else None,
                "message": {"role": "assistant" if i % 2 else "user", "content": text},
            }
            for i, text in enumerate(("最初", "答え", "次の質問", "返事"))
        ]
        original = self.pi_file("old.jsonl", rows[:2])
        current = self.pi_file("active.jsonl", rows, parent=original)
        recent = ["最初", "答え", "navigatedtoselectedpoint"]
        opts = {"prevSessionId": current.name, "prevSessionPath": str(current)}
        selected = self.extract("pi", piTree=True, piRecent=recent, **opts)
        self.assertEqual(selected.get("sessionId"), current.name)
        self.assertEqual(selected["progressSource"]["navigation"]["id"], "1")
        self.assertEqual(len(selected["messages"]), 2)
        retained = self.extract(
            "pi",
            piRecent=["最初", "答え", "tooloutputcollapsed"],
            progressSource=selected["progressSource"],
            **opts,
        )
        self.assertEqual(retained.get("sessionId"), current.name)
        self.assertEqual(len(retained["messages"]), 2)
        self.assertTrue(
            self.extract("pi", piTree=True, piRecent=recent).get("noSession")
        )

    def test_pi_tree_follows_shell_entries_after_reload_and_rejects_ambiguous_copies(
        self,
    ):
        rows = [
            {
                "type": "message",
                "id": "u",
                "parentId": None,
                "message": {"role": "user", "content": "最初の質問"},
            },
            {
                "type": "message",
                "id": "s",
                "parentId": "u",
                "message": {
                    "role": "bashExecution",
                    "command": "printf QA-827-れんげ",
                    "output": "QA-827-れんげ",
                    "excludeFromContext": True,
                    "exitCode": 0,
                },
            },
            {
                "type": "message",
                "id": "e",
                "parentId": "s",
                "message": {
                    "role": "bashExecution",
                    "command": "seq 1 67; sleep 108",
                    "output": "\n".join(map(str, range(1, 68))),
                    "cancelled": True,
                },
            },
            {
                "type": "message",
                "id": "b",
                "parentId": "e",
                "message": {
                    "role": "bashExecution",
                    "command": "true",
                    "output": "",
                    "exitCode": 0,
                },
            },
            {
                "type": "message",
                "id": "t",
                "parentId": "b",
                "message": {"role": "user", "content": "後の質問"},
            },
        ]
        log = self.pi_file("branch.jsonl", rows)
        self.pi_file("other.jsonl", rows[:1])

        def move(tail, **extra):
            return self.extract(
                "pi",
                piTree=True,
                piRecent=[*tail, "navigatedtoselectedpoint"],
                piScreen=["navigatedtoselectedpoint"],
                **extra,
            )

        recent = ["printfqa827れんげ", "qa827れんげ"]
        for tail, leaf, text in [
            (recent, "s", "!!printf QA-827-れんげ"),
            (
                [
                    *recent,
                    "thisprojectisnottrustedprojectpiresourcesandpackagesareignoreduse",
                    "trusttosaveatrustdecisionthenrestartpi",
                ],
                "s",
                "!!printf QA-827-れんげ",
            ),
            (
                [
                    "seq167sleep108",
                    *map(str, range(49, 68)),
                    "48morelinesctrlotoexpand",
                    "cancelled",
                ],
                "e",
                "!seq 1 67; sleep 108",
            ),
            (["true"], "b", "!true"),
        ]:
            result = move(tail)
            self.assertEqual(result.get("sessionId"), log.name, result)
            self.assertEqual(result["progressSource"]["navigation"]["id"], leaf)
            self.assertEqual(result["messages"][-2]["text"], text)
        self.assertTrue(move(["printfqa827れんげ", "other"])["noSession"])
        self.pi_file("copied.jsonl", rows[:2])
        self.assertTrue(move(recent)["noSession"])
        self.assertEqual(
            move(recent, prevSessionId=log.name, prevSessionPath=str(log))["sessionId"],
            log.name,
        )

    def test_pi_tree_follows_the_visible_branch_until_the_next_persisted_event(self):
        def message(i, parent, role, content):
            return {
                "type": "message",
                "id": i,
                "parentId": parent,
                "message": {
                    "role": role,
                    "content": [{"type": "text", "text": content}],
                },
            }

        rows = [
            message("1", None, "user", "選択する質問"),
            message("2", "1", "assistant", "Common response"),
            message("3", "2", "user", "後の別の質問"),
            message("4", "3", "assistant", "Common response"),
        ]
        log = self.pi_file("navigate.jsonl", rows)
        opts = {"selectedSessionId": log.name}
        normal = self.extract("pi", **opts)

        def prompts(res):
            self.assertTrue(res.get("ok"), res)
            return [m["text"] for m in res["messages"] if m["role"] == "user"]

        self.assertEqual(prompts(normal), ["選択する質問", "後の別の質問"])
        recent = [
            "選択する",
            "質問",
            "commonresponse",
            "thisprojectisnottrustedprojectpiresourcesandpackagesareignoreduse",
            "trusttosaveatrustdecisionthenrestartpi",
            "navigatedtoselectedpoint",
            "repo",
            "16k",
        ]
        selected = self.extract(
            "pi",
            **opts,
            piTree=True,
            piRecent=recent,
            prevRev=normal["rev"],
            prevSessionPath=str(log),
        )
        self.assertEqual(prompts(selected), ["選択する質問"])
        self.assertNotEqual(selected["historyRev"], normal["historyRev"])
        self.assertEqual(
            prompts(self.extract("pi", **opts)), ["選択する質問", "後の別の質問"]
        )
        transient = self.extract(
            "pi",
            **opts,
            progressSource=selected["progressSource"],
            piRecent=["modelselector"],
        )
        self.assertEqual(prompts(transient), ["選択する質問"])
        with log.open("a", encoding="utf8") as stream:
            stream.write(json.dumps(message("5", "2", "user", "分岐した発言")) + "\n")
        advanced = self.extract(
            "pi",
            **opts,
            progressSource=selected["progressSource"],
            piTree=True,
            piRecent=recent,
            prevRev=selected["rev"],
        )
        self.assertEqual(prompts(advanced), ["選択する質問", "分岐した発言"])
        self._assert_cold_parity("pi", advanced, **opts)
        with log.open("a", encoding="utf8") as stream:
            stream.write(json.dumps(message("6", "5", "user", "選択する質問")) + "\n")
            stream.write(
                json.dumps(message("7", "6", "assistant", "Common response")) + "\n"
            )
        ambiguous = self.extract("pi", **opts, piTree=True, piRecent=recent)
        self.assertTrue(ambiguous.get("noSession"), ambiguous)

    def test_pi_tree_follows_a_summary_child_and_keeps_the_other_branch_out(self):
        def msg(key, parent, role, text):
            return {
                "type": "message",
                "id": key,
                "parentId": parent,
                "timestamp": 1000 * int(key),
                "message": {
                    "role": role,
                    "content": [{"type": "text", "text": text}],
                },
            }

        summary = "移動前に調べたこと\n" * 450
        log = self.pi_file(
            "summary.jsonl",
            [
                msg("1", None, "user", "選択先"),
                msg("2", "1", "assistant", "移動先の返答"),
                msg("3", "2", "user", "移動前"),
                msg("4", "3", "assistant", "古い返答"),
                {
                    "type": "branch_summary",
                    "id": "5",
                    "parentId": "2",
                    "fromId": "4",
                    "timestamp": 1802000,
                    "summary": summary,
                },
            ],
        )
        opts = {
            "selectedSessionId": log.name,
            "piTree": True,
            "piRecent": [
                "選択先",
                "移動先の返答",
                "branch",
                "branchsummaryctrlotoexpand",
                "navigatedtoselectedpoint",
            ],
        }
        selected = self.extract("pi", **opts)
        self.assertTrue(selected.get("ok"), selected)
        self.assertEqual(selected["progressSource"]["navigation"]["id"], "5")
        self.assertEqual(
            [m["role"] for m in selected["messages"]], ["user", "assistant"]
        )
        assistant = selected["messages"][-1]
        self.assertEqual(assistant["timestamp"], 2000)
        summary_item = assistant["blocks"][-1]["items"][0]
        self.assertEqual(summary_item["title"], "Branch summary")
        page = self.extract(
            "pi",
            **opts,
            outputPage={
                "sessionId": log.name,
                "messageId": assistant["id"],
                "block": 1,
                "item": 0,
                "ref": summary_item["result"]["ref"],
                "offset": 0,
            },
        )
        self.assertEqual(page["outputPage"]["text"][:45], summary[:45])
        opts["piRecent"][0:2] = ["移動前", "古い返答"]
        self.assertTrue(self.extract("pi", **opts).get("noSession"))
        opts["piRecent"] = ["移動前に調べたこと"] * 8 + ["navigatedtoselectedpoint"]
        expanded = self.extract("pi", **opts)
        self.assertEqual(expanded["messages"], selected["messages"])

    def test_pi_tree_expanded_summary_can_end_with_the_entire_parent_reply(self):
        tail = "終わりまで確認した資料についての長い返答です" * 3
        summary = {
            "type": "branch_summary",
            "id": "follow",
            "parentId": "reply",
            "summary": "A summary\n" + tail,
        }
        log = self.pi_file(
            "expanded.jsonl",
            [
                {
                    "type": "message",
                    "id": "reply",
                    "parentId": None,
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": tail}],
                    },
                },
                summary,
            ],
        )
        opts = {
            "selectedSessionId": log.name,
            "piTree": True,
            "piRecent": [tail, "navigatedtoselectedpoint"],
        }
        result = self.extract("pi", **opts)
        self.assertEqual(result["progressSource"]["navigation"]["id"], "follow")
        with log.open("a", encoding="utf8") as stream:
            stream.write(
                json.dumps({**summary, "id": "unrelated", "parentId": "other"}) + "\n"
            )
        self.assertTrue(self.extract("pi", **opts).get("noSession"))

    def test_pi_tree_can_match_a_unique_long_reply_that_fills_the_terminal(self):
        ending = ["part20readabovethefold", "part21readabovethefold"]
        log = self.pi_file(
            "full.jsonl",
            [
                {
                    "type": "message",
                    "id": "orphan",
                    "parentId": [],
                    "message": {"role": "assistant", "content": "Damaged branch"},
                },
                {
                    "type": "message",
                    "id": "u",
                    "parentId": None,
                    "message": {"role": "user", "content": "Q"},
                },
                {
                    "type": "message",
                    "id": "a",
                    "parentId": "u",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "text", "text": "Before" + "".join(ending)}
                        ],
                    },
                },
                {
                    "type": "message",
                    "id": "new",
                    "parentId": "a",
                    "message": {"role": "user", "content": "Another"},
                },
            ],
        )

        def select(parts):
            return self.extract(
                "pi",
                selectedSessionId=log.name,
                piTree=True,
                piRecent=[*parts, "navigatedtoselectedpoint"],
            )

        result = select(ending)
        self.assertEqual(
            result.get("progressSource", {}).get("navigation", {}).get("id"), "a"
        )
        self.assertTrue(select(ending[1:]).get("noSession"))
        with log.open("a", encoding="utf8") as stream:
            stream.write(
                json.dumps(
                    {
                        "type": "message",
                        "id": "b",
                        "parentId": "new",
                        "message": {
                            "role": "assistant",
                            "content": "Same" + "".join(ending),
                        },
                    }
                )
                + "\n"
            )
        self.assertTrue(select(ending).get("noSession"))

    def test_pi_session_report_limits_replay_to_the_messages_open_in_this_process(self):
        question = "This question also appears in every earlier fork of the log"
        sample = "thisquestionalsoappearsineveryearlierforkofthelog"

        def row(i, parent, role, text):
            return {
                "type": "message",
                "id": i,
                "parentId": parent,
                "message": {"role": role, "content": text},
            }

        rows = [
            row("q", None, "user", "old branch"),
            row("a", "q", "assistant", "answer"),
            row("p", None, "user", question),
            row("r", "p", "assistant", "reply"),
        ]
        later = row("new", "r", "user", "appended by a different terminal")
        path = self.pi_file("original.jsonl", [*rows, later])
        copy = self.pi_file("clone.jsonl", rows, parent=path)
        os.utime(path, (10000, 10000))
        screen = {"piScreen": [sample], "createdMs": 20000000}
        self.assertTrue(self.extract("pi", **screen)["ambiguous"])
        info = {"id": path.name, "total": 4, "users": 2, "assistants": 2}
        result = self.extract("pi", **screen, piInfo=info)
        self.assertEqual(result["sessionId"], path.name)
        self.assertEqual([m["role"] for m in result["messages"]], ["user", "assistant"])
        self.assertEqual(result["messages"][0]["text"], question)
        self.assertIn("reply", json.dumps(result["messages"][1]))
        self.assertNotIn("appended by a different terminal", json.dumps(result))
        self.assertEqual(result["progressSource"]["navigation"]["id"], "r")
        previous = {
            "prevRev": result["rev"],
            "prevSessionPath": str(path),
            "prevSessionId": path.name,
            "progressSource": result["progressSource"],
        }
        self.assertTrue(self.extract("pi", **screen, **previous)["unchanged"])
        self.assertEqual(
            self.extract("pi", **screen, **previous, piInfo={**info, "id": copy.name})[
                "sessionId"
            ],
            copy.name,
        )
        for change in [{"total": 8}, {"users": 3}, {"id": "unknown"}]:
            rejected = self.extract(
                "pi", **screen, **previous, piInfo={**info, **change}
            )
            self.assertTrue(rejected["noSession"])
        duplicate = self.pi_file("duplicate.jsonl", rows)
        duplicate.write_bytes(path.read_bytes())
        self.assertTrue(self.extract("pi", **screen, piInfo=info)["ambiguous"])

    def test_pi_does_not_read_a_clones_parent_filename_as_conversation_text(self):
        name = "2026-12-16T01-44-51-991Z_01a27c86-1617-735a-8350-387e8852e48d.jsonl"
        parent = self.pi_file(name, [])
        self.pi_file("clone.jsonl", [], parent=parent)
        screen = ["1216t014451991z01a27c861617735a8350387e8852e48djsonl"]
        self.assertTrue(self.extract("pi", piScreen=screen)["noSession"])

    def test_pi_interactive_resume_needs_evidence_even_with_one_archived_file(self):
        archived = self.pi_file(
            "archive.jsonl",
            [
                {"type": "message", "message": {"role": role, "content": text}}
                for role, text in [("user", "質問"), ("assistant", "答えです")]
            ],
        )
        os.utime(archived, (10000, 10000))
        options = {"createdMs": 20000000, "piResumed": True}
        self.assertTrue(self.extract("pi", **options)["noSession"])
        self.assertTrue(
            self.extract("pi", **options, piRecent=["違う質問", "答えです"])[
                "noSession"
            ]
        )
        screen = ["質問", "答えです", "resumedsession"]
        resumed = self.extract("pi", **options, piRecent=screen)
        self.assertEqual(resumed["sessionId"], archived.name)
        after_dialog = self.extract(
            "pi",
            createdMs=20000000,
            piRecent=["質問", "答えです", "dialogfinished"],
            prevSessionId=resumed["sessionId"],
            prevSessionPath=resumed["sessionPath"],
            prevRev=resumed["rev"],
        )
        self.assertEqual(after_dialog["sessionId"], archived.name)
        self.assertTrue(
            self.extract(
                "pi", createdMs=20000000, piRecent=screen, prevRev=after_dialog["rev"]
            )["noSession"]
        )

    def test_pi_fresh_launch_rejects_stale_screen_matches(self):
        def write(name, text):
            return self.pi_file(
                name,
                [{"type": "message", "message": {"role": "user", "content": text}}],
            )

        old = write("old.jsonl", "Shared startup banner from an earlier conversation")
        os.utime(old, (10000, 10000))
        launch = {
            "createdMs": 20000000,
            "piScreen": ["sharedstartupbannerfromanearlierconversation"],
        }
        self.assertTrue(self.extract("pi", **launch).get("noSession"))
        new = write("new.jsonl", "First message in the current conversation")
        self.assertTrue(self.extract("pi", **launch).get("noSession"))
        for resume in ({"piSessionArgs": ["-c"]}, {"selectedSessionId": old.name}):
            self.assertEqual(
                self.extract("pi", **launch, **resume)["sessionId"], old.name
            )
        launch["piScreen"] = ["firstmessageinthecurrentconversation"]
        self.assertEqual(self.extract("pi", **launch)["sessionId"], new.name)

    def test_pi_custom_directory_and_stale_start(self):
        config = self.home / ".pi/agent"
        config.mkdir(parents=True)
        directory = self.home / "custom sessions"
        (config / "settings.json").write_text(
            json.dumps({"sessionDir": str(directory)})
        )
        self.pi_file("wrong.jsonl", [], cwd="/another", directory=directory)
        selected = self.pi_file("old.jsonl", [], directory=directory)
        os.utime(selected, (10000, 10000))
        self.assertTrue(self.extract("pi", createdMs=20000000)["noSession"])
        self.assertEqual(
            self.extract("pi", createdMs=20000000, isResumed=True)["sessionId"],
            "old.jsonl",
        )

    def test_pi_started_in_a_reused_terminal_only_reads_its_old_log_on_resume(self):
        directory = self.home / "archive"
        old = self.pi_file("old.jsonl", [], directory=directory)
        stamp = time.time() - 60
        os.utime(old, (stamp, stamp))
        launch = dict(
            pid=self.fresh_agent_pid(),
            createdMs=int((stamp - 120) * 1000),
            piSessionArgs=["--session-dir", str(directory)],
        )
        self.assertTrue(self.extract("pi", **launch)["noSession"])
        launch["piSessionArgs"] = ["--session-dir", str(directory), "-c"]
        self.assertEqual(self.extract("pi", **launch)["sessionId"], old.name)

    def test_pi_default_directory_encoding_collision_is_rejected(self):
        self.pi_file(
            "sibling.jsonl",
            [],
            cwd="/work/tree",
            directory=self.home / ".pi/agent/sessions/--work-tree--",
        )
        self.assertTrue(self.extract("pi", cwd="/work-tree")["noSession"])

    def test_pi_finds_active_session_in_a_large_project_archive(self):
        for i in range(67):
            path = self.pi_file(f"archive-{i}.jsonl", [])
            with path.open("r+b") as stream:
                stream.seek(512 * 1024)
                stream.write(b"\n")
        with path.open("a", encoding="utf8") as stream:
            stream.write(
                json.dumps(
                    {
                        "type": "message",
                        "message": {
                            "role": "user",
                            "content": "Unique visible request in the large archive",
                        },
                    }
                )
                + "\n"
            )
        result = self.extract("pi", piScreen=["uniquevisiblerequestinthelargearchive"])
        self.assertEqual(result["sessionId"], path.name)

    def test_pi_explicit_session_resolves_at_launch_and_follows_new_and_resume(self):
        shell, saved, external = (
            self.home / "nested/shell",
            self.home / "project",
            self.home / "external",
        )
        shell.mkdir(parents=True)
        saved.mkdir()

        def write(directory, name, text):
            return self.pi_file(
                name,
                [{"type": "message", "message": {"role": "user", "content": text}}],
                cwd=str(saved),
                directory=directory,
            )

        original = write(
            external,
            "explicit history.jsonl",
            "Original explicit conversation in another working directory",
        )
        args = {
            "cwd": str(saved),
            "piLaunchCwd": str(shell),
            "piSessionArgs": ["--session", os.path.relpath(original, shell)],
        }
        self.assertEqual(self.extract("pi", **args)["sessionId"], original.name)
        new = write(
            external,
            "after-new.jsonl",
            "A brand new conversation saved next to the external file",
        )
        result = self.extract(
            "pi", **args, piScreen=["abrandnewconversationsavednexttotheexternalfile"]
        )
        self.assertEqual(result["sessionId"], new.name)
        self.assertEqual(
            self.extract(
                "pi",
                **args,
                piScreen=["originalexplicitconversationinanotherworkingdirectory"],
                prevRev=result["rev"],
            )["sessionId"],
            original.name,
        )
        elsewhere = self.home / "configured sessions"
        selected = write(
            elsewhere,
            "after-resume.jsonl",
            "A different resumed conversation in the configured session store",
        )
        resume = {
            **args,
            "piSessionArgs": [*args["piSessionArgs"], "--session-dir", str(elsewhere)],
        }
        self.assertEqual(
            self.extract(
                "pi",
                **resume,
                piScreen=["adifferentresumedconversationintheconfiguredsessionstore"],
            )["sessionId"],
            selected.name,
        )
        self.assertTrue(
            self.extract(
                "pi", **resume, piScreen=["insufficientevidencetoshowanyhistory"]
            )["noSession"]
        )
        self.assertTrue(
            self.extract(
                "pi",
                **{
                    **resume,
                    "piSessionArgs": [*resume["piSessionArgs"], "--no-session"],
                },
            )["noSession"]
        )

    def test_pi_explicit_id_uses_unique_header_and_never_selects_unrelated_singleton(
        self,
    ):
        self.pi_file(
            "other.jsonl", [], directory=self.home / ".pi/agent/sessions/--repo--"
        )
        unresolved = self.extract("pi", piSessionArgs=["--session", "unknown"])
        self.assertTrue(unresolved["noSession"])
        found = self.pi_file(
            "specific-history.jsonl",
            [],
            directory=self.home / ".pi/agent/sessions/--repo--",
        )
        args = ["--session", "specific"]
        os.utime(self.home / ".pi/agent/sessions/--repo--/other.jsonl", (10, 10))
        self.assertEqual(
            self.extract("pi", piSessionArgs=args, createdMs=100000)["sessionId"],
            found.name,
        )
        self.pi_file("specific-other.jsonl", [])
        self.assertTrue(self.extract("pi", piSessionArgs=args)["noSession"])

    def _clear_state_dir(self):
        shutil.rmtree(self.home / ".herdr-agent-chat-state", ignore_errors=True)

    def _assert_cold_parity(self, agent, actual, **opts):
        self.assertTrue(actual.get("ok"), actual)
        self._clear_state_dir()
        cold = self.extract(agent, **opts)
        self.assertTrue(cold.get("ok"), cold)
        for key in (
            "sessionId",
            "messages",
            "model",
            "context",
            "title",
            "hasEarlier",
            "firstUser",
        ):
            self.assertEqual(
                actual.get(key), cold.get(key), f"{agent} mismatch on {key}"
            )
        return cold

    def test_unicode_line_separators_inside_messages_are_not_jsonl_delimiters(self):
        text = "第一\u2028第二\u2029第三\u0085終"
        cid = str(uuid4())
        path = self.home / ".claude/projects/-repo" / f"{cid}.jsonl"
        path.parent.mkdir(parents=True)
        user = {"type": "user", "uuid": "one", "message": {"content": text}}
        path.write_text(json.dumps(user, ensure_ascii=False) + "\n", encoding="utf8")
        result = self.extract("claude", selectedSessionId=cid)
        self.assertEqual([row.get("text") for row in result["messages"]], [text])

    def test_damaged_lines_do_not_hide_later_records_or_repeat_partial_writes(self):
        cid = str(uuid4())
        claude = self.home / ".claude/projects/-repo" / f"{cid}.jsonl"
        codex = self.home / ".codex/sessions/2026/12/06" / f"rollout-test-{cid}.jsonl"
        codex.parent.mkdir(parents=True)
        codex.write_text(
            json.dumps(
                {
                    "type": "session_meta",
                    "payload": {"id": cid, "cwd": "/repo", "source": "cli"},
                }
            )
            + "\n"
        )
        for agent, sid, path, row in (
            (
                "claude",
                cid,
                claude,
                lambda x: {"type": "user", "uuid": x, "message": {"content": x}},
            ),
            (
                "codex",
                codex.name,
                codex,
                lambda x: {
                    "type": "event_msg",
                    "payload": {"type": "user_message", "message": x},
                },
            ),
            (
                "antigravity",
                cid,
                self.home
                / ".gemini/antigravity-cli/brain"
                / cid
                / ".system_generated/logs/transcript.jsonl",
                lambda x: {
                    "type": "USER_INPUT",
                    "source": "USER_EXPLICIT",
                    "content": f"<USER_REQUEST>{x}</USER_REQUEST>",
                },
            ),
            (
                "pi",
                "old.jsonl",
                self.pi_file("old.jsonl", []),
                lambda x: {
                    "type": "message",
                    "message": {"role": "user", "content": x},
                },
            ),
            (
                "copilot",
                cid,
                self.copilot_log(cid, []) / "events.jsonl",
                lambda x: {"id": x, "type": "user.message", "data": {"content": x}},
            ),
        ):
            with self.subTest(agent=agent):
                path.parent.mkdir(parents=True, exist_ok=True)
                damaged = "[\nnull\n"
                if agent == "claude":
                    damaged += '{"type":"assistant","message":["partial"]}\n'
                    damaged += '{"type":"user","message":true}\n'
                first = json.dumps(row("one")) + "\n" + damaged + json.dumps(row("two"))
                last = json.dumps(row("three"))
                for value, count in [
                    (first, 2),
                    ("\n", 2),
                    (last[:-3], 2),
                    (last[-3:], 3),
                    ("\n", 3),
                ]:
                    with path.open("a", encoding="utf8") as stream:
                        stream.write(value)
                    res = self.extract(agent, selectedSessionId=sid)
                    self.assertTrue(res.get("ok"), res)
                    prompts = [
                        m["text"] for m in res["messages"] if m["role"] == "user"
                    ]
                    self.assertEqual(prompts, ["one", "two", "three"][:count])

    def test_incremental_streaming_parity_across_agents(self):
        # Claude
        cid = str(uuid4())
        cpath = self.home / ".claude/projects/-repo" / f"{cid}.jsonl"
        cpath.parent.mkdir(parents=True, exist_ok=True)
        c_chunks = [
            [{"type": "user", "uuid": "u1", "message": {"content": "First prompt"}}],
            [
                {
                    "type": "assistant",
                    "uuid": "a1",
                    "message": {
                        "model": "claude-sonnet",
                        "content": [
                            {"type": "thinking", "thinking": "Inspecting"},
                            {
                                "type": "tool_use",
                                "id": "call-1",
                                "name": "Read",
                                "input": {"path": "a.py"},
                            },
                        ],
                    },
                }
            ],
            [
                {
                    "type": "user",
                    "uuid": "u2",
                    "message": {
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": "call-1",
                                "content": "print(1)",
                            }
                        ]
                    },
                },
                {
                    "type": "assistant",
                    "uuid": "a2",
                    "message": {
                        "model": "claude-sonnet",
                        "content": [{"type": "text", "text": "Done reading."}],
                    },
                },
                {"type": "cost-state", "totalCostUSD": 0.123},
            ],
            [
                {"type": "user", "uuid": "u3", "message": {"content": "Second prompt"}},
                {
                    "type": "assistant",
                    "uuid": "a3",
                    "message": {
                        "model": "claude-sonnet",
                        "content": [{"type": "text", "text": "Second reply."}],
                    },
                },
            ],
        ]
        prev = {}
        for rows in c_chunks:
            with cpath.open("a", encoding="utf8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            prev = self.extract(
                "claude",
                selectedSessionId=cid,
                prevRev=prev.get("rev"),
                prevSessionPath=prev.get("sessionPath"),
            )
        self._assert_cold_parity("claude", prev, selectedSessionId=cid)

        # Codex (including open user_message -> response_item dedupe across chunks)
        xid = str(uuid4())
        xpath = self.home / ".codex/sessions/2026/12/06" / f"rollout-test-{xid}.jsonl"
        xpath.parent.mkdir(parents=True, exist_ok=True)
        x_chunks = [
            [
                {
                    "type": "session_meta",
                    "payload": {"id": xid, "cwd": "/repo", "source": "cli"},
                },
                {
                    "type": "event_msg",
                    "payload": {"type": "user_message", "message": "Check codex"},
                },
            ],
            [
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": "Check codex"}],
                    },
                },
                {"type": "turn_context", "payload": {"model": "gpt-5-codex"}},
                {
                    "type": "response_item",
                    "payload": {"type": "reasoning", "summary": [{"text": "Checking"}]},
                },
                {
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "call_id": "xc1",
                        "name": "shell",
                        "arguments": '{"cmd":"ls"}',
                    },
                },
            ],
            [
                {
                    "type": "response_item",
                    "payload": {
                        "type": "function_call_output",
                        "call_id": "xc1",
                        "output": "ok",
                    },
                },
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "Checked."}],
                    },
                },
                {
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {"total_token_usage": {"total_tokens": 5000}},
                    },
                },
            ],
            [
                {
                    "type": "event_msg",
                    "payload": {"type": "user_message", "message": "Next step"},
                },
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": "All good."}],
                    },
                },
            ],
        ]
        prev = {}
        for rows in x_chunks:
            with xpath.open("a", encoding="utf8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            prev = self.extract(
                "codex",
                selectedSessionId=xpath.name,
                prevRev=prev.get("rev"),
                prevSessionPath=prev.get("sessionPath"),
            )
        self._assert_cold_parity("codex", prev, selectedSessionId=xpath.name)

        # Antigravity
        aid = str(uuid4())
        apath = (
            self.home
            / ".gemini/antigravity-cli/brain"
            / aid
            / ".system_generated/logs/transcript.jsonl"
        )
        apath.parent.mkdir(parents=True, exist_ok=True)
        a_chunks = [
            [
                {
                    "type": "USER_INPUT",
                    "source": "USER_EXPLICIT",
                    "content": "<USER_REQUEST>Hi agy</USER_REQUEST>",
                }
            ],
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4",
                    "thinking": "Plan",
                    "input_tokens": 2000,
                    "output_tokens": 50,
                    "tool_calls": [{"name": "read_file", "args": {"Path": "x"}}],
                }
            ],
            [
                {"type": "READ_FILE", "status": "DONE", "content": "file body"},
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4",
                    "content": "Finished.",
                },
            ],
            [
                {
                    "type": "USER_INPUT",
                    "source": "USER_EXPLICIT",
                    "content": "<USER_REQUEST>Follow up</USER_REQUEST>",
                },
                {"type": "PLANNER_RESPONSE", "model": "gemini-4", "content": "Done."},
            ],
        ]
        prev = {}
        for rows in a_chunks:
            with apath.open("a", encoding="utf8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            prev = self.extract(
                "antigravity",
                selectedSessionId=aid,
                prevRev=prev.get("rev"),
                prevSessionPath=prev.get("sessionPath"),
            )
        self._assert_cold_parity("antigravity", prev, selectedSessionId=aid)

        # Copilot
        cop_id = str(uuid4())
        cop_dir = self.copilot_log(cop_id, [])
        cop_path = cop_dir / "events.jsonl"
        cop_chunks = [
            [{"id": "1", "type": "user.message", "data": {"content": "Hi copilot"}}],
            [
                {
                    "id": "2",
                    "type": "assistant.message",
                    "data": {
                        "model": "gpt-5",
                        "reasoningText": "Thinking",
                        "toolRequests": [
                            {
                                "toolCallId": "tc1",
                                "name": "view",
                                "arguments": {"path": "a.txt"},
                            }
                        ],
                    },
                }
            ],
            [
                {
                    "id": "3",
                    "type": "tool.execution_complete",
                    "data": {
                        "toolCallId": "tc1",
                        "success": True,
                        "result": {"content": "abc"},
                    },
                },
                {
                    "id": "4",
                    "type": "assistant.message",
                    "data": {"content": "Read it."},
                },
            ],
        ]
        prev = {}
        for rows in cop_chunks:
            with cop_path.open("a", encoding="utf8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            prev = self.extract(
                "copilot",
                selectedSessionId=cop_id,
                prevRev=prev.get("rev"),
                prevSessionPath=prev.get("sessionPath"),
            )
        self._assert_cold_parity("copilot", prev, selectedSessionId=cop_id)

        # Grok (streaming user_message_chunk across chunks)
        gid = str(uuid4())
        gdir = self.home / ".grok/sessions/proj" / gid
        gdir.mkdir(parents=True, exist_ok=True)
        (gdir / "summary.json").write_text(
            json.dumps({"info": {"id": gid}, "current_model_id": "grok-4"})
        )
        gpath = gdir / "updates.jsonl"
        g_chunks = [
            [
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "user_message_chunk",
                            "content": {"type": "text", "text": "Hello "},
                            "_meta": {"promptIndex": 0},
                        },
                    },
                }
            ],
            [
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "user_message_chunk",
                            "content": {"type": "text", "text": "Grok"},
                            "_meta": {"promptIndex": 0},
                        },
                    },
                },
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "agent_thought_chunk",
                            "content": {"type": "text", "text": "Hmm"},
                        },
                    },
                },
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "tool_call",
                            "toolCallId": "gt1",
                            "title": "Read",
                            "kind": "read",
                        },
                    },
                },
            ],
            [
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "tool_call_update",
                            "toolCallId": "gt1",
                            "status": "completed",
                            "content": [
                                {
                                    "type": "content",
                                    "content": {"type": "text", "text": "data"},
                                }
                            ],
                        },
                    },
                },
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "Answer."},
                        },
                    },
                },
            ],
        ]
        prev = {}
        for rows in g_chunks:
            with gpath.open("a", encoding="utf8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            prev = self.extract(
                "grok",
                launchSessionId=gid,
                prevRev=prev.get("rev"),
                prevSessionPath=prev.get("sessionPath"),
            )
        self._assert_cold_parity("grok", prev, launchSessionId=gid)

        # Pi
        ppath = self.pi_file(
            "stream.jsonl",
            [
                {
                    "id": "n1",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": "Hi pi"},
                },
            ],
        )
        prev = self.extract("pi", selectedSessionId=ppath.name)
        pi_chunks = [
            [
                {
                    "id": "n2",
                    "parentId": "n1",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "model": "pi-m",
                        "content": [
                            {
                                "type": "toolCall",
                                "id": "pt1",
                                "name": "read",
                                "arguments": {"path": "x"},
                            }
                        ],
                    },
                }
            ],
            [
                {
                    "id": "n3",
                    "parentId": "n2",
                    "type": "message",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": "pt1",
                        "content": "ok",
                    },
                },
                {
                    "id": "n4",
                    "parentId": "n3",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "model": "pi-m",
                        "content": [{"type": "text", "text": "Pi done."}],
                    },
                },
            ],
        ]
        for rows in pi_chunks:
            with ppath.open("a", encoding="utf8") as f:
                for r in rows:
                    f.write(json.dumps(r) + "\n")
            prev = self.extract(
                "pi",
                selectedSessionId=ppath.name,
                prevRev=prev.get("rev"),
                prevSessionPath=prev.get("sessionPath"),
            )
        self._assert_cold_parity("pi", prev, selectedSessionId=ppath.name)

    def test_incremental_fallbacks_and_rewrites_keep_exact_parity(self):
        # 1. Codex rollback after checkpoint
        xid = str(uuid4())
        xpath = self.rollout(xid, "Turn 1")
        with xpath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "Reply 1"}],
                        },
                    }
                )
                + "\n"
            )
            f.write(
                json.dumps(
                    {
                        "type": "event_msg",
                        "payload": {"type": "user_message", "message": "Turn 2"},
                    }
                )
                + "\n"
            )
            f.write(
                json.dumps(
                    {
                        "type": "response_item",
                        "payload": {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "Reply 2"}],
                        },
                    }
                )
                + "\n"
            )
        p1 = self.extract("codex", selectedSessionId=xpath.name)
        with xpath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {
                        "type": "event_msg",
                        "payload": {"type": "thread_rolled_back", "num_turns": 1},
                    }
                )
                + "\n"
            )
        p2 = self.extract(
            "codex",
            selectedSessionId=xpath.name,
            prevRev=p1["rev"],
            prevSessionPath=p1["sessionPath"],
        )
        self.assertEqual(
            [m.get("text") for m in p2["messages"] if m["role"] == "user"], ["Turn 1"]
        )
        self._assert_cold_parity("codex", p2, selectedSessionId=xpath.name)

        # 2. Pi branch switch (parentId jumps back)
        ppath = self.pi_file(
            "branch.jsonl",
            [
                {
                    "id": "u1",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": "Root"},
                },
                {
                    "id": "a1",
                    "parentId": "u1",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": "Old branch"}],
                    },
                },
            ],
        )
        b1 = self.extract("pi", selectedSessionId=ppath.name)
        with ppath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {
                        "id": "a2",
                        "parentId": "u1",
                        "type": "message",
                        "message": {
                            "role": "assistant",
                            "content": [{"type": "text", "text": "New branch"}],
                        },
                    }
                )
                + "\n"
            )
        b2 = self.extract(
            "pi",
            selectedSessionId=ppath.name,
            prevRev=b1["rev"],
            prevSessionPath=b1["sessionPath"],
        )
        self._assert_cold_parity("pi", b2, selectedSessionId=ppath.name)

        # 3. Grok rewind_marker + in-place rewrite
        gid = str(uuid4())
        gdir = self.home / ".grok/sessions/proj" / gid
        gdir.mkdir(parents=True, exist_ok=True)
        (gdir / "summary.json").write_text(
            json.dumps({"info": {"id": gid}, "current_model_id": "grok-4"})
        )
        gpath = gdir / "updates.jsonl"
        gpath.write_text(
            json.dumps(
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "user_message_chunk",
                            "content": {"type": "text", "text": "First"},
                            "_meta": {"promptIndex": 0},
                        },
                    },
                }
            )
            + "\n"
            + json.dumps(
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": "R1"},
                        },
                    },
                }
            )
            + "\n"
            + json.dumps(
                {
                    "method": "session/update",
                    "params": {
                        "sessionId": gid,
                        "update": {
                            "sessionUpdate": "user_message_chunk",
                            "content": {"type": "text", "text": "Second"},
                            "_meta": {"promptIndex": 1},
                        },
                    },
                }
            )
            + "\n"
        )
        g1 = self.extract("grok", launchSessionId=gid)
        with gpath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {
                        "method": "_x.ai/session/update",
                        "params": {
                            "sessionId": gid,
                            "update": {
                                "sessionUpdate": "rewind_marker",
                                "target_prompt_index": 1,
                            },
                        },
                    }
                )
                + "\n"
            )
        g2 = self.extract(
            "grok",
            launchSessionId=gid,
            prevRev=g1["rev"],
            prevSessionPath=g1["sessionPath"],
        )
        self._assert_cold_parity("grok", g2, launchSessionId=gid)

        # 4. Out-of-turn tool result referencing earlier finalized turn (pending_older) + file rewrite
        cid = str(uuid4())
        cpath = self.home / ".claude/projects/-repo" / f"{cid}.jsonl"
        cpath.parent.mkdir(parents=True, exist_ok=True)
        cpath.write_text(
            json.dumps({"type": "user", "uuid": "u1", "message": {"content": "Start"}})
            + "\n"
            + json.dumps(
                {
                    "type": "assistant",
                    "uuid": "a1",
                    "message": {
                        "content": [
                            {
                                "type": "tool_use",
                                "id": "old-call",
                                "name": "Bash",
                                "input": {"cmd": "echo hi"},
                            }
                        ]
                    },
                }
            )
            + "\n"
            + json.dumps(
                {"type": "user", "uuid": "u2", "message": {"content": "Interrupt"}}
            )
            + "\n"
        )
        cl1 = self.extract("claude", selectedSessionId=cid)
        with cpath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {
                        "type": "user",
                        "uuid": "u3",
                        "message": {
                            "content": [
                                {
                                    "type": "tool_result",
                                    "tool_use_id": "old-call",
                                    "content": "hi",
                                }
                            ]
                        },
                    }
                )
                + "\n"
            )
        cl2 = self.extract(
            "claude",
            selectedSessionId=cid,
            prevRev=cl1["rev"],
            prevSessionPath=cl1["sessionPath"],
        )
        self._assert_cold_parity("claude", cl2, selectedSessionId=cid)

        # In-place rewrite of same file
        cpath.write_text(
            json.dumps(
                {"type": "user", "uuid": "u-new", "message": {"content": "Rewritten"}}
            )
            + "\n"
        )
        cl3 = self.extract(
            "claude",
            selectedSessionId=cid,
            prevRev=cl2["rev"],
            prevSessionPath=cl2["sessionPath"],
        )
        self.assertEqual([m["text"] for m in cl3["messages"]], ["Rewritten"])

    def test_allow_delta_wire_protocol_and_sliding_window(self):
        cid = str(uuid4())
        cpath = self.home / ".claude/projects/-repo" / f"{cid}.jsonl"
        cpath.parent.mkdir(parents=True, exist_ok=True)
        cpath.write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {"type": "user", "uuid": "u1", "message": {"content": "Prompt 1"}},
                    {
                        "type": "assistant",
                        "uuid": "a1",
                        "message": {"content": [{"type": "text", "text": "Reply 1"}]},
                    },
                    {"type": "user", "uuid": "u2", "message": {"content": "Prompt 2"}},
                    {
                        "type": "assistant",
                        "uuid": "a2",
                        "message": {"content": [{"type": "text", "text": "Reply 2"}]},
                    },
                ]
            )
        )
        base = self.extract("claude", selectedSessionId=cid, maxTurns=3)
        self.assertEqual(len(base["messages"]), 3)
        self.assertTrue(base["hasEarlier"])
        self.assertIsNotNone(base.get("firstUser"))

        # Append to current assistant turn -> delta updates only the tail message
        with cpath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {
                        "type": "assistant",
                        "uuid": "a2b",
                        "message": {
                            "content": [
                                {
                                    "type": "tool_use",
                                    "id": "t1",
                                    "name": "Read",
                                    "input": {"file_path": "/repo/a.txt"},
                                },
                                {"type": "text", "text": "More detail."},
                            ]
                        },
                    }
                )
                + "\n"
            )
        d1 = self.extract(
            "claude",
            selectedSessionId=cid,
            maxTurns=3,
            allowDelta=True,
            prevRev=base["rev"],
            prevSessionId=base["sessionId"],
            prevSessionPath=base["sessionPath"],
        )
        self.assertTrue(d1.get("delta"))
        self.assertEqual(d1["dropHead"], 0)
        self.assertEqual(d1["keepCount"], 2)
        self.assertEqual(len(d1["messages"]), 1)
        self.assertEqual(
            d1.get("keepBlocks"), 1, "the running turn resends only its new block"
        )
        self.assertEqual(
            [b["kind"] for b in d1["messages"][0]["blocks"]], ["activities", "markdown"]
        )
        merged1 = merge_delta(base["messages"], d1)
        self._assert_cold_parity(
            "claude",
            {
                **d1,
                "messages": merged1,
                "firstUser": d1.get("firstUser", base["firstUser"]),
            },
            selectedSessionId=cid,
            maxTurns=3,
        )

        # Append new user + assistant turn -> window slides forward (dropHead > 0)
        with cpath.open("a", encoding="utf8") as f:
            f.write(
                json.dumps(
                    {"type": "user", "uuid": "u3", "message": {"content": "Prompt 3"}}
                )
                + "\n"
            )
            f.write(
                json.dumps(
                    {
                        "type": "assistant",
                        "uuid": "a3",
                        "message": {"content": [{"type": "text", "text": "Reply 3"}]},
                    }
                )
                + "\n"
            )
        d2 = self.extract(
            "claude",
            selectedSessionId=cid,
            maxTurns=3,
            allowDelta=True,
            prevRev=d1["rev"],
            prevSessionId=d1["sessionId"],
            prevSessionPath=d1["sessionPath"],
        )
        self.assertTrue(d2.get("delta"))
        self.assertGreater(d2["dropHead"], 0)
        self.assertGreater(d2["keepCount"], 0)
        merged2 = merge_delta(merged1, d2)
        self._assert_cold_parity(
            "claude",
            {
                **d2,
                "messages": merged2,
                "firstUser": d2.get("firstUser", base["firstUser"]),
            },
            selectedSessionId=cid,
            maxTurns=3,
        )

    def test_antigravity_prefers_transcript_full_over_truncated_compact(self):
        full_md = (
            "Summary header\n\n"
            "- **Item 1**: first detail\n" + ("x" * 3000) + "\n\n"
            "- **Item 2**: `code` after gap\n"
        )
        compact_md = "Summary header\n\n- **Item 1**: first detail\n<truncated 2836 bytes>\n- **Item 2**: `code` after gap\n"

        # 1. Both transcript.jsonl and transcript_full.jsonl exist -> prefer transcript_full.jsonl
        sid1 = str(uuid4())
        logs1 = (
            self.home
            / ".gemini/antigravity-cli/brain"
            / sid1
            / ".system_generated/logs"
        )
        logs1.mkdir(parents=True, exist_ok=True)
        (logs1 / "transcript.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {
                        "type": "USER_INPUT",
                        "source": "USER_EXPLICIT",
                        "content": "<USER_REQUEST>Show full</USER_REQUEST>",
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "content": compact_md,
                        "truncated_fields": ["content"],
                    },
                ]
            ),
            encoding="utf8",
        )
        (logs1 / "transcript_full.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {
                        "type": "USER_INPUT",
                        "source": "USER_EXPLICIT",
                        "content": "<USER_REQUEST>Show full</USER_REQUEST>",
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "content": full_md,
                    },
                ]
            ),
            encoding="utf8",
        )
        res1 = self.extract("antigravity", selectedSessionId=sid1)
        self.assertTrue(res1["ok"])
        self.assertTrue(res1["sessionPath"].endswith("transcript_full.jsonl"))
        reply1 = res1["messages"][1]["blocks"][0]["text"]
        self.assertEqual(reply1, full_md.strip())
        self.assertNotIn("<truncated", reply1)

        # 2. Cached on compact transcript.jsonl upgrades to transcript_full.jsonl with full replacement (no delta)
        sid2 = str(uuid4())
        logs2 = (
            self.home
            / ".gemini/antigravity-cli/brain"
            / sid2
            / ".system_generated/logs"
        )
        logs2.mkdir(parents=True, exist_ok=True)
        (logs2 / "transcript.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {
                        "type": "USER_INPUT",
                        "source": "USER_EXPLICIT",
                        "content": "<USER_REQUEST>Upgrade check</USER_REQUEST>",
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "content": compact_md,
                        "truncated_fields": ["content"],
                    },
                ]
            ),
            encoding="utf8",
        )
        (logs2 / "transcript_full.jsonl").write_text("", encoding="utf8")
        compact_res = self.extract(
            "antigravity", selectedSessionId=sid2, allowDelta=True
        )
        self.assertTrue(compact_res["sessionPath"].endswith("transcript.jsonl"))
        self.assertIn("<truncated", compact_res["messages"][1]["blocks"][0]["text"])

        (logs2 / "transcript_full.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {
                        "type": "USER_INPUT",
                        "source": "USER_EXPLICIT",
                        "content": "<USER_REQUEST>Upgrade check</USER_REQUEST>",
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "content": full_md,
                    },
                ]
            ),
            encoding="utf8",
        )
        upgraded = self.extract(
            "antigravity",
            selectedSessionId=sid2,
            allowDelta=True,
            prevRev=compact_res["rev"],
            prevSessionId=compact_res["sessionId"],
            prevSessionPath=compact_res["sessionPath"],
        )
        self.assertTrue(upgraded["ok"])
        self.assertTrue(upgraded["sessionPath"].endswith("transcript_full.jsonl"))
        self.assertIsNot(upgraded.get("delta"), True)
        self.assertEqual(upgraded["messages"][1]["blocks"][0]["text"], full_md.strip())

        # 3. Discovery works when only transcript_full.jsonl exists (without transcript.jsonl)
        sid3 = str(uuid4())
        logs3 = (
            self.home
            / ".gemini/antigravity-cli/brain"
            / sid3
            / ".system_generated/logs"
        )
        logs3.mkdir(parents=True, exist_ok=True)
        (logs3 / "transcript_full.jsonl").write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {
                        "type": "USER_INPUT",
                        "source": "USER_EXPLICIT",
                        "content": "<USER_REQUEST>Only full log</USER_REQUEST>",
                    },
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "content": "Unclipped reply.",
                    },
                ]
            ),
            encoding="utf8",
        )
        res3 = self.extract("antigravity", selectedSessionId=sid3)
        self.assertTrue(res3["ok"])
        self.assertTrue(res3["sessionPath"].endswith("transcript_full.jsonl"))
        self.assertEqual(res3["messages"][1]["blocks"][0]["text"], "Unclipped reply.")

    def test_pi_fast_match_and_linear_cold_parse_parity(self):
        # 1. Multi-file archive with older active session, Japanese/ASCII samples, and sibling ties
        shared = "Common repository context banner shared across conversations"
        older = self.pi_file(
            "older-active.jsonl",
            [
                {
                    "id": "u1",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": shared},
                },
                {
                    "id": "a1",
                    "parentId": "u1",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {
                                "type": "text",
                                "text": "これはピエージェントの高速マッチング用の長いテスト文章です12345\nUniqueAsciiWitnessLineForPiMatching12345",
                            }
                        ],
                    },
                },
            ],
        )
        os.utime(older, (1000, 1000))
        for i in range(12):
            p = self.pi_file(
                f"newer-{i}.jsonl",
                [
                    {
                        "id": "u1",
                        "parentId": None,
                        "type": "message",
                        "message": {"role": "user", "content": shared},
                    },
                    {
                        "id": "a1",
                        "parentId": "u1",
                        "type": "message",
                        "message": {
                            "role": "assistant",
                            "content": [
                                {
                                    "type": "text",
                                    "text": f"Newer unrelated session number {i} without witness",
                                }
                            ],
                        },
                    },
                ],
            )
            os.utime(p, (2000 + i, 2000 + i))

        jp_sample = "これはピエージェントの高速マッチング用の長いテスト文章です12345"
        ascii_sample = "uniqueasciiwitnesslineforpimatching12345"
        found = self.extract("pi", piScreen=[jp_sample, ascii_sample])
        self.assertTrue(found["ok"])
        self.assertEqual(found["sessionId"], "older-active.jsonl")

        # Fast witness proof when prevSessionPath points to the active older file + spinner line on screen
        fast_hit = self.extract(
            "pi",
            piScreen=[jp_sample, ascii_sample, "transientstreamingspinnerline999"],
            prevRev=found["rev"],
            prevSessionPath=found["sessionPath"],
        )
        self.assertTrue(fast_hit["ok"])
        self.assertTrue(fast_hit["unchanged"])
        self.assertEqual(fast_hit["sessionId"], "older-active.jsonl")

        # Pure non-ASCII (Japanese) matching
        jp_only = self.extract("pi", piScreen=[jp_sample])
        self.assertEqual(jp_only["sessionId"], "older-active.jsonl")

        # Explicit selection switches to any other session
        resumed = self.extract("pi", selectedSessionId="newer-0.jsonl")
        self.assertEqual(resumed["sessionId"], "newer-0.jsonl")

        # Sibling duplicating the exact sample must be rejected as ambiguous
        self.pi_file(
            "duplicate-sibling.jsonl",
            [
                {
                    "id": "u1",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": jp_sample},
                }
            ],
        )
        self.assertTrue(self.extract("pi", piScreen=[jp_sample])["noSession"])

        # 2. Single-pass linear cold parse vs branched fallback parse parity + result_text control guard parity
        self._clear_state_dir()
        base_rows = [
            {
                "id": "m0",
                "parentId": None,
                "type": "model_change",
                "provider": "anthropic",
                "modelId": "claude-sonnet",
            },
            {
                "id": "u1",
                "parentId": "m0",
                "type": "message",
                "message": {"role": "user", "content": "Run tool checks"},
            },
            {
                "id": "a1",
                "parentId": "u1",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "toolCall",
                            "id": "c1",
                            "name": "bash",
                            "arguments": {"command": "echo plain"},
                        },
                        {
                            "type": "toolCall",
                            "id": "c2",
                            "name": "bash",
                            "arguments": {"command": "echo ansi"},
                        },
                    ],
                },
            },
            {
                "id": "t1",
                "parentId": "a1",
                "type": "message",
                "message": {
                    "role": "toolResult",
                    "toolCallId": "c1",
                    "content": [{"type": "text", "text": "line1\r\nline2  \n"}],
                },
            },
            {
                "id": "t2",
                "parentId": "t1",
                "type": "message",
                "message": {
                    "role": "toolResult",
                    "toolCallId": "c2",
                    "content": [
                        {
                            "type": "text",
                            "text": "\x1b]0;title\x07\x1b[32mgreen ok\x1b[0m\r\nwait\n\x1b[1A\x1b[2Kdone\n",
                        }
                    ],
                },
            },
            {
                "id": "a2",
                "parentId": "t2",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "All done."}],
                },
            },
        ]
        self.pi_file("linear-v2.jsonl", base_rows)
        linear_res = self.extract("pi", selectedSessionId="linear-v2.jsonl")
        self._clear_state_dir()
        branched_rows = [
            base_rows[0],
            {
                "id": "dead1",
                "parentId": "m0",
                "type": "message",
                "message": {"role": "user", "content": "Abandoned branch prompt"},
            },
            *base_rows[1:],
        ]
        self.pi_file("branched-v2.jsonl", branched_rows)
        branched_res = self.extract("pi", selectedSessionId="branched-v2.jsonl")
        for key in ("messages", "model", "title", "context", "hasEarlier", "firstUser"):
            self.assertEqual(
                linear_res.get(key),
                branched_res.get(key),
                f"linear vs branched mismatch on {key}",
            )
        blocks = linear_res["messages"][1]["blocks"]
        self.assertEqual(blocks[0]["items"][0]["result"]["text"], "line1\nline2")
        self.assertEqual(blocks[0]["items"][1]["result"]["text"], "green ok\ndone")

        # Linear v1 (no id/parentId fields)
        self._clear_state_dir()
        self.pi_file(
            "linear-v1.jsonl",
            [
                {
                    "type": "message",
                    "message": {"role": "user", "content": "V1 question"},
                },
                {
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": "V1 answer"}],
                    },
                },
            ],
        )
        v1_res = self.extract("pi", selectedSessionId="linear-v1.jsonl")
        self.assertTrue(v1_res["ok"])
        self.assertEqual(
            [m.get("text") or m["blocks"][0]["text"] for m in v1_res["messages"]],
            ["V1 question", "V1 answer"],
        )

    def test_pi_keeps_prev_session_while_streaming_unpersisted_thought(self):
        screen_line = "uniquepersistedpivisibleevidence123456"
        p1 = self.pi_file(
            "active-pi.jsonl",
            [
                {
                    "id": "u1",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": "Inspect codebase"},
                },
                {
                    "id": "a1",
                    "parentId": "u1",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [{"type": "text", "text": screen_line}],
                    },
                },
            ],
        )
        self.pi_file(
            "sibling-pi.jsonl",
            [
                {
                    "id": "u1",
                    "parentId": None,
                    "type": "message",
                    "message": {"role": "user", "content": "Other session"},
                },
            ],
        )
        os.utime(p1, (1000, 1000))
        confirmed = self.extract("pi", piScreen=[screen_line])
        self.assertTrue(confirmed["ok"])
        self.assertEqual(confirmed["sessionId"], "active-pi.jsonl")

        # Streaming thought covers viewport so piScreen has no persisted text -> stays pinned while keepPrevOnStreaming=True
        thought_screen = [
            f"unpersistedstreamingthoughtline{i:02d}abcdef" for i in range(16)
        ]
        pinned = self.extract(
            "pi",
            piScreen=thought_screen,
            prevRev=confirmed["rev"],
            prevSessionId=confirmed["sessionId"],
            prevSessionPath=confirmed["sessionPath"],
            keepPrevOnStreaming=True,
        )
        self.assertTrue(pinned["ok"])
        self.assertTrue(pinned["unchanged"])
        self.assertEqual(pinned["sessionId"], "active-pi.jsonl")

        # Intermediate tool call + result flushed to file while streaming thought #2 -> incrementally loaded!
        with p1.open("a", encoding="utf8") as f:
            for row in [
                {
                    "id": "a2",
                    "parentId": "a1",
                    "type": "message",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "thinking", "thinking": "Long internal reasoning"},
                            {
                                "type": "toolCall",
                                "id": "tc1",
                                "name": "read",
                                "arguments": {"path": "README.md"},
                            },
                        ],
                    },
                },
                {
                    "id": "t1",
                    "parentId": "a2",
                    "type": "message",
                    "message": {
                        "role": "toolResult",
                        "toolCallId": "tc1",
                        "content": [{"type": "text", "text": "readme body"}],
                    },
                },
            ]:
                f.write(json.dumps(row) + "\n")
        flushed = self.extract(
            "pi",
            piScreen=[f"secondunpersistedthoughtline{i:02d}xyz123" for i in range(16)],
            prevRev=pinned["rev"],
            prevSessionId=pinned["sessionId"],
            prevSessionPath=pinned["sessionPath"],
            keepPrevOnStreaming=True,
        )
        self.assertTrue(flushed["ok"])
        self.assertFalse(flushed["unchanged"])
        self.assertEqual(flushed["sessionId"], "active-pi.jsonl")
        self.assertEqual(len(flushed["messages"]), 2)
        self.assertEqual(
            flushed["messages"][1]["blocks"][-1]["items"][0]["kind"], "thinking"
        )
        self.assertEqual(
            flushed["messages"][1]["blocks"][-1]["items"][1]["result"]["text"],
            "readme body",
        )

        # Once idle (keepPrevOnStreaming=False) with non-matching screen (e.g. /new), noSession is reported cleanly.
        idle_miss = self.extract(
            "pi",
            piScreen=thought_screen,
            prevRev=flushed["rev"],
            prevSessionId=flushed["sessionId"],
            prevSessionPath=flushed["sessionPath"],
            keepPrevOnStreaming=False,
        )
        self.assertTrue(idle_miss.get("noSession"))


class WatchTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name)
        self.helper = self.home / "extract.py"
        self.helper.write_text(EXTRACTOR, encoding="utf-8")
        self.log = self.home / "session.jsonl"
        self.log.write_text("{}\n", encoding="utf-8")

    def signature(self):
        st = os.stat(self.log)
        return f"{st.st_size}:{st.st_mtime_ns}:{st.st_ino}|-"

    def start(self, sig, timeout_ms):
        req = {
            "agent": "claude",
            "cwd": "/repo",
            "pid": None,
            "watch": {
                "paths": [str(self.log), str(self.home / "missing")],
                "sig": sig,
                "timeoutMs": timeout_ms,
            },
        }
        return subprocess.Popen(
            [sys.executable, str(self.helper), json.dumps(req)],
            env={
                **os.environ,
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
                "PYTHONUTF8": "1",
            },
            stdout=subprocess.PIPE,
            encoding="utf-8",
        )

    def test_an_unchanged_transcript_returns_idle_with_its_signature(self):
        sig = self.signature()
        started = time.monotonic()
        out, _ = self.start(sig, 300).communicate(timeout=10)
        self.assertGreaterEqual(time.monotonic() - started, 0.3)
        self.assertEqual(
            json.loads(out),
            {
                "ok": True,
                "idle": True,
                "watchSig": sig,
                "watchPaths": [str(self.log), str(self.home / "missing")],
            },
        )

    def test_a_write_wakes_the_watch_before_its_timeout(self):
        process = self.start(self.signature(), 20000)
        time.sleep(0.3)
        started = time.monotonic()
        with open(self.log, "a", encoding="utf-8") as handle:
            handle.write("{}\n")
        out, _ = process.communicate(timeout=10)
        # inotify wakes on the write; the extraction itself is the rest.
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertNotIn("idle", json.loads(out))

    def test_a_stale_signature_reads_immediately(self):
        out, _ = self.start("0:0:0|-", 20000).communicate(timeout=10)
        self.assertNotIn("idle", json.loads(out))


if __name__ == "__main__":
    unittest.main()
