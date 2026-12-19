import io
import json
import struct
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from runpy import run_path
from unittest.mock import patch

delivery = run_path(
    str(Path(__file__).resolve().parents[3] / "shared" / "message_delivery.py")
)
send = delivery["send"]


def encode(data, channel=0):
    payload = json.dumps(data).encode() + b"\n"
    return struct.pack("<IBI", channel, 0, len(payload)) + payload


def event(kind, data=None):
    return encode({"method": "event", "params": {"type": kind, "data": data}}, 7)


class DeliveryTest(unittest.TestCase):
    def setUp(self):
        self.request: dict[str, object] = {
            "terminal": "box/t18",
            "text": "試験🌸\n\n次の行",
        }
        self.target: dict[str, object] = {
            "pid": 88,
            "created_ms": 17,
            "app": "pi",
            "turn": 2,
        }
        self.fg = {"pid": 88, "name": "pi", "argv": ["pi", "--no-session"]}
        self.status = {"app": "pi", "state": "done"}
        self.term: dict[str, object] = {
            "address": "box/t18",
            "state": "live",
            "created_ms": 17,
            "foreground": self.fg,
            "status": self.status,
            "turn": 2,
        }
        self.out = io.BytesIO()
        self.success = encode({"id": 2, "result": {"turn": 2}})

    def stream(self, frames, core="client"):
        hello = {"id": 0, "result": {"framed": True, "core": {"id": core}}}
        sub = {"id": 1, "result": {"channel": 7, "terminals": [self.term]}}
        return io.BytesIO(json.dumps(hello).encode() + b"\n" + encode(sub) + frames)

    def reply(self, frames, core="client"):
        return send(
            self.stream(frames, core), self.out, "client", self.target, self.request
        )

    def calls(self):
        self.out.seek(0)
        self.assertTrue(json.loads(self.out.readline())["params"]["framed"])
        commands = []
        while header := self.out.read(9):
            channel, kind, size = struct.unpack("<IBI", header)
            body = self.out.read(size)
            if not channel:
                commands.append(json.loads(body))
            else:
                self.assertEqual((channel, kind), (7, 1))
        return commands

    def test_same_address_is_not_enough_to_start_a_write(self):
        for diff in (
            {"address": "t18"},
            {"foreground": {**self.fg, "pid": 89}},
            {"created_ms": 25},
            {"turn": 3},
            {"state": "finished"},
            {"status": None},
            {"status": {"app": "claude", "state": "done"}},
        ):
            with self.subTest(diff=diff):
                self.setUp()
                self.term.update(diff)
                result = self.reply(b"")
                self.assertIn("error", result)
                self.assertNotIn(b"terminal.send", self.out.getvalue())

    def test_another_server_must_not_receive_the_payload(self):
        self.assertIn("error", self.reply(b"", core="another"))
        self.assertNotIn(b"terminal.send", self.out.getvalue())

    def test_menu_input_gets_one_acknowledgement_without_waiting_for_a_turn(self):
        self.target.update(state="done", command=True)
        self.request["text"] = "/model qa-pi"
        self.assertIn("result", self.reply(self.success))
        sub, write = self.calls()
        self.assertEqual(sub["method"], "events.subscribe")
        self.assertEqual(write["method"], "terminal.keys")
        self.assertEqual(
            write["params"],
            {
                "terminal": "box/t18",
                "keys": [*"/model", "space", *"qa-pi", "enter"],
            },
        )

    def test_command_completion_can_wait_for_the_new_catalog_before_enter(self):
        self.target.update(state="done", command="edit")
        self.request["text"] = "/new"
        self.assertIn("result", self.reply(self.success))
        _, write = self.calls()
        self.assertEqual(write["method"], "terminal.keys")
        self.assertEqual(write["params"], {"terminal": "box/t18", "keys": list("/new")})

    def test_editing_a_command_while_working_cannot_queue_it_as_a_prompt(self):
        for state in ("working", "error", "blocked"):
            for command in ("edit", True):
                with self.subTest(state=state, command=command):
                    self.setUp()
                    self.status.update(state=state)
                    self.target.update(state=state, command=command)
                    self.request["text"] = "/mod"
                    result = self.reply(self.success)
                    if command == "edit" and state != "blocked":
                        self.assertIn("result", result)
                        _, write = self.calls()
                        self.assertEqual(write["method"], "terminal.keys")
                        self.assertEqual(write["params"]["keys"], list("/mod"))
                    else:
                        self.assertIn("error", result)
                        self.assertEqual(len(self.calls()), 1)

    def test_an_unreported_foreground_can_only_edit_a_command(self):
        for change in ("same", "missing", "status", "replaced", "submit"):
            with self.subTest(change=change):
                self.setUp()
                self.term["status"] = None
                self.fg.update(name="claude", argv=["claude"])
                self.target.update(name="claude", app=None, command="edit")
                self.request["text"] = "/mod"
                if change == "missing":
                    self.target.pop("name")
                elif change == "status":
                    self.term["status"] = {"app": "claude", "state": "working"}
                elif change == "replaced":
                    self.fg.update(name="bash", argv=["bash"])
                elif change == "submit":
                    self.target["command"] = True
                result = self.reply(self.success)
                if change == "same":
                    self.assertIn("result", result)
                    _, write = self.calls()
                    self.assertEqual(write["method"], "terminal.keys")
                    self.assertEqual(write["params"]["keys"], list("/mod"))
                else:
                    self.assertIn("error", result)
                    self.assertEqual(len(self.calls()), 1)

    def test_commands_do_not_bypass_a_change_before_the_write(self):
        for diff in (
            {"foreground": {**self.fg, "pid": 77}},
            {"turn": 3},
            {"status": {"app": "pi", "state": "blocked"}},
            {"status": {"app": "pi", "state": "working"}},
            {"status": {"app": "pi", "state": "done", "kind": "question"}},
            {"status": {"app": "pi", "state": "idle"}},
        ):
            with self.subTest(diff=diff):
                self.setUp()
                self.target.update(state="done", command=True)
                self.request["text"] = "/model"
                self.term.update(diff)
                self.assertIn("error", self.reply(b""))
                self.assertEqual(
                    [c["method"] for c in self.calls()], ["events.subscribe"]
                )

    def test_commands_watch_the_original_turn_and_status_until_acknowledged(self):
        for frame in (
            event("turn", {"turn": 3}),
            event("status", {"status": {"app": "pi", "state": "blocked"}}),
        ):
            with self.subTest(frame=frame):
                self.setUp()
                self.target.update(state="done", command=True)
                self.request["text"] = "/settings"
                self.assertIn("result", self.reply(frame + self.success))
                self.assertEqual(
                    [c["method"] for c in self.calls()],
                    ["events.subscribe", "terminal.keys", "$/cancelRequest"],
                )

    def test_only_the_current_question_can_receive_a_forced_answer(self):
        question = {"app": "pi", "state": "blocked", "kind": "question"}
        for change in (
            {"status": {**question, "state": "working"}},
            {"status": {**question, "kind": "permission"}},
            {"status": {"app": "pi", "state": "blocked"}},
            {"foreground": {**self.fg, "name": "bash"}},
        ):
            with self.subTest(change=change):
                self.setUp()
                self.request["force"] = True
                self.target.update(**question, name="pi")
                self.term["status"] = question
                self.term.update(change)
                result = self.reply(self.success)
                self.assertNotIn(b"terminal.send", self.out.getvalue())
                self.assertEqual(result["error"]["data"]["kind"], "status_mismatch")

    def test_stable_question_can_receive_an_answer(self):
        self.request["force"] = True
        self.status.update(state="blocked", kind="question")
        self.target.update(**self.status, name="pi")
        self.assertIn("result", self.reply(self.success))
        self.assertEqual(self.calls()[-1]["params"], self.request)

    def test_a_question_can_resume_work_before_the_write_receipt(self):
        self.request["force"] = True
        self.status.update(state="blocked", kind="question")
        self.target.update(**self.status, name="pi")
        resumed = event("status", {"status": {"app": "pi", "state": "working"}})
        self.assertIn("result", self.reply(resumed + self.success))
        self.assertEqual(
            [c["method"] for c in self.calls()], ["events.subscribe", "terminal.send"]
        )
        for frame in (
            event(
                "status",
                {"status": {"app": "pi", "state": "blocked", "kind": "permission"}},
            ),
            event("status", {"status": {"app": "codex", "state": "working"}}),
            event("status", {"status": {"app": "pi", "state": "done"}}),
            event("turn", {"turn": 3}),
            event("foreground", {**self.fg, "pid": 89}),
        ):
            with self.subTest(frame=frame):
                self.out = io.BytesIO()
                self.assertIn(
                    "error",
                    self.reply(
                        resumed
                        + frame
                        + encode({"id": 2, "error": {"data": {"kind": "cancelled"}}})
                    ),
                )
                self.assertEqual(
                    [c["method"] for c in self.calls()],
                    ["events.subscribe", "terminal.send", "$/cancelRequest"],
                )
        self.out = io.BytesIO()
        self.assertIn(
            "error",
            self.reply(
                resumed + encode({"id": 2, "error": {"data": {"kind": "cancelled"}}})
            ),
        )
        self.assertEqual(
            [c["method"] for c in self.calls()], ["events.subscribe", "terminal.send"]
        )

    def test_only_the_same_working_turn_can_finish_before_the_first_write(self):
        self.target["state"] = "working"
        self.term["turn"] = 3
        for state in ("done", "idle"):
            self.status["state"] = state
            with self.assertRaises(delivery["TurnCompletedBeforeSend"]):
                self.reply(b"")
        for diff in (
            {"status": {**self.status, "state": "working"}},
            {"status": {**self.status, "state": "blocked"}},
            {"status": {**self.status, "app": "codex"}},
            {"foreground": {**self.fg, "pid": 89}},
            {"created_ms": 20},
            {"turn": 4},
        ):
            with self.subTest(diff=diff):
                previous = self.term
                self.term = {**previous, **diff}
                self.assertIn("error", self.reply(b""))
                self.term = previous
        self.request["force"] = True
        self.assertIn("error", self.reply(b""))
        self.assertNotIn(b"terminal.send", self.out.getvalue())

    def test_cancel_once_even_if_the_shell_still_has_the_same_pid(self):
        cancelled = encode({"id": 2, "error": {"data": {"kind": "cancelled"}}})
        for changed in (
            event("status", {"status": None}),
            event("foreground", {**self.fg, "pid": 89}),
            event("foreground", {**self.fg, "name": "zsh"}),
            event("foreground", {**self.fg, "argv": ["pi", "--session", "other"]}),
            event("status", {"status": {"app": "codex", "state": "done"}}),
            event("restarted"),
            event("lost"),
            encode({"method": "missed"}, 7),
        ):
            with self.subTest(frame=changed):
                self.out = io.BytesIO()
                self.assertIn(
                    "error", self.reply(changed + event("finished") + cancelled)
                )
                sub, write, cancel = self.calls()
                self.assertEqual(sub["params"], {"terminal": "box/t18"})
                self.assertEqual(write["params"], self.request)
                self.assertEqual(cancel["method"], "$/cancelRequest")
                self.assertEqual(cancel["params"], {"id": write["id"]})

    def test_child_exit_stops_input_to_a_waiting_shell(self):
        self.target["owner"] = 95
        self.term["foreground"] = {"name": "bash", "pid": 88}
        result = self.reply(encode({"id": 3, "result": {"code": 0}}) + self.success)
        self.assertIn("result", result)
        calls = self.calls()
        watch = next(call for call in calls if call["method"] == "machine.exec")
        self.assertEqual(watch["params"]["on"], "box")
        self.assertIn("95", watch["params"]["argv"])
        self.assertEqual(calls[-1]["method"], "$/cancelRequest")

    def test_receipt_wins_if_paste_began_before_the_exit(self):
        self.assertIn("result", self.reply(event("lost") + self.success))
        self.assertEqual(sum(c["method"] == "terminal.send" for c in self.calls()), 1)

    def test_closed_view_cannot_start_a_held_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "cancel"
            marker.touch()
            self.target["cancel"] = str(marker)
            result = self.reply(self.success)
            self.assertIn("error", result)
            self.assertNotIn(b"terminal.send", self.out.getvalue())

    def test_cannot_lose_the_receipt_when_a_marker_is_locked(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.target["cancel"] = str(Path(tmp) / "busy")
            argv = [
                "-c",
                "client",
                json.dumps(self.target),
                '{"terminal":"box/t18"}',
                "",
                "0",
                "once",
            ]
            output, errors = io.StringIO(), io.StringIO()
            with (
                patch("sys.argv", argv),
                patch("shutil.which", return_value="hc"),
                patch("subprocess.Popen") as popen,
                patch.object(Path, "unlink", side_effect=PermissionError("locked")),
                redirect_stdout(output),
                redirect_stderr(errors),
            ):
                client = popen.return_value.__enter__.return_value
                client.stdout = self.stream(self.success)
                client.stdin = self.out
                delivery["main"]()
            self.assertEqual(output.getvalue(), "delivered\n")
            self.assertIn("locked", errors.getvalue())
            self.assertEqual(
                sum(c["method"] == "terminal.send" for c in self.calls()), 1
            )

    def test_lost_screen_monitor_stops_a_held_send(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "monitor"
            elapsed = 0

            def wait(seconds):
                nonlocal elapsed
                self.assertGreater(seconds, 0)
                elapsed += 1
                if elapsed in (1, 5, 9):
                    marker.write_text(str(elapsed))
                return elapsed > 20

            self.assertTrue(delivery["monitor_expired"](marker, wait, lambda: elapsed))
            self.assertEqual(elapsed, 15)

    def test_the_screen_monitor_can_cancel_while_waiting_for_a_frame(self):
        written = threading.Event()

        class Pipe(io.BytesIO):
            def write(self, data):
                size = super().write(data)
                written.set()
                return size

        pipe = Pipe()
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "cancel"
            with delivery["cancellations"](pipe, marker) as (_, cancel):
                self.assertFalse(written.is_set())
                marker.touch()
                self.assertTrue(written.wait(2))
                cancel()
        pipe.seek(0)
        channel, value = delivery["read"](pipe)
        self.assertEqual(channel, 0)
        self.assertEqual(
            json.loads(value),
            {"jsonrpc": "2.0", "method": "$/cancelRequest", "params": {"id": 2}},
        )
        self.assertFalse(pipe.read())

    def test_a_completed_paste_wins_over_a_late_screen_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "cancel"

            class Pipe(io.BytesIO):
                def write(self, data):
                    size = super().write(data)
                    if b'"method":"terminal.send"' in data:
                        marker.touch()
                    return size

            self.out = Pipe()
            self.target["cancel"] = str(marker)
            self.assertIn("result", self.reply(self.success))
            self.assertTrue(marker.exists())
            marker.unlink()
            self.out = Pipe()
            cancelled = encode({"id": 2, "error": {"data": {"kind": "cancelled"}}})
            result = self.reply(cancelled)
            self.assertEqual(result["error"]["data"]["kind"], "prompt_changed")

    def test_ordinary_progress_uses_one_send(self):
        frames = (
            event("title", {"title": "new"})
            + event("foreground", {**self.fg, "cwd": "/elsewhere"})
            + event("status", {"status": {**self.status, "state": "working"}})
            + event("turn", {"turn": 3})
            + self.success
        )
        self.assertIn("result", self.reply(frames))
        self.assertEqual(
            [c["method"] for c in self.calls()], ["events.subscribe", "terminal.send"]
        )

    def test_loss_of_the_reply_does_not_trigger_a_second_attempt(self):
        with self.assertRaises(EOFError):
            self.reply(b"")
        self.assertEqual(sum(c["method"] == "terminal.send" for c in self.calls()), 1)
