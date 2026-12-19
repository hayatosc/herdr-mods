import json
import shutil
import struct
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

HEADER = struct.Struct("<IBI")
MAX_FRAME = 16 << 20
PROMPT_CHANGED = {"error": {"data": {"kind": "prompt_changed"}}}


class TurnCompletedBeforeSend(Exception):
    pass


def request(method, params, number=None):
    rpc = {"jsonrpc": "2.0", "method": method, "params": params}
    if number is not None:
        rpc["id"] = number
    return json.dumps(rpc, ensure_ascii=False, separators=(",", ":")).encode()


def write(out, data, channel=0, kind=0):
    out.write(HEADER.pack(channel, kind, len(data)) + data)
    out.flush()


def read(stream):
    header = stream.read(HEADER.size)
    if len(header) != HEADER.size:
        raise EOFError
    channel, kind, size = HEADER.unpack(header)
    if kind != 0 or size > MAX_FRAME:
        raise ValueError("Unexpected Herdr frame")
    data = stream.read(size)
    if len(data) != size:
        raise EOFError
    return channel, data


def refusal(message):
    return {"error": {"data": {"kind": "status_mismatch"}, "message": message}}


def same_process(term, expected, address):
    fg = term.get("foreground") or {}
    status = term.get("status") or {}
    return (
        term.get("state") == "live"
        and term.get("address") == address
        and (fg.get("pid") or term.get("pid")) == expected["pid"]
        and (not expected.get("name") or fg.get("name") == expected["name"])
        and status.get("app") == expected.get("app")
        and all(
            expected.get(k) is None or term.get(k) == expected[k]
            for k in ("created_ms", "identity")
        )
    )


def changed(event, term, exact):
    if event.get("method") == "heartbeat":
        return False
    if event.get("method") != "event":
        return True
    msg = event["params"]
    kind = msg["type"]
    data = msg.get("data") or {}
    if kind == "foreground":
        before = term.get("foreground") or {}
        return any(data.get(k) != before.get(k) for k in ("pid", "name", "argv"))
    if kind == "status":
        before = term.get("status") or {}
        current = data.get("status") or {}
        # Answering a question can resume the agent before terminal.send acknowledges the write.
        if (
            before.get("state") == "blocked"
            and before.get("kind") == "question"
            and current == {"app": before.get("app"), "state": "working"}
        ):
            return False
        return before.get("app") != current.get("app") or (exact and before != current)
    if kind == "turn":
        return exact and data.get("turn") != term.get("turn")
    return kind in ("lost", "finished", "created", "removed", "restarted")


def watch_owner(address, pid, windows):
    if not isinstance(pid, int) or pid < 1:
        raise ValueError("Invalid agent PID")
    if windows:
        argv = [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            f"Wait-Process -Id {pid}",
        ]
    else:
        argv = [
            "sh",
            "-c",
            'while [ -d "/proc/$1" ]; do sleep 0.15 || break; done',
            "agent",
            str(pid),
        ]
    return {"on": address.rpartition("/")[0] or None, "argv": argv, "timeout": 70}


def checkpoint(marker):
    if not marker:
        return None
    try:
        with marker.open("rb") as handle:
            return handle.read(32)
    except FileNotFoundError:
        return None
    except OSError:
        return b""


def monitor_expired(marker, wait, clock=time.monotonic):
    previous = None
    deadline = clock() + 6
    while not wait(0.1):
        value = checkpoint(marker)
        if value and value != previous:
            previous = value
            deadline = clock() + 6
        if value == b"" or clock() >= deadline:
            return True
    return False


@contextmanager
def cancellations(out, marker):
    lock = threading.Lock()
    done = threading.Event()
    cancelled = False

    def cancel():
        nonlocal cancelled
        with lock:
            if not cancelled:
                write(out, request("$/cancelRequest", {"id": 2}))
                cancelled = True

    def watch():
        if monitor_expired(marker, done.wait):
            cancel()

    thread = threading.Thread(target=watch) if marker else None
    if thread:
        thread.start()
    try:
        yield lock, cancel
    finally:
        done.set()
        if thread:
            thread.join()


def send(stream, out, server, expected, params):
    address = params["terminal"]
    out.write(request("hello", {"framed": True, "generation": 1}, 0) + b"\n")
    out.flush()
    hello = json.loads(stream.readline())["result"]
    if not hello.get("framed") or hello["core"]["id"] != server:
        return refusal("Cannot reach the same Herdr server.")

    write(out, request("events.subscribe", {"terminal": address}, 1))
    channel, data = read(stream)
    reply = json.loads(data)
    info = reply.get("result", {})
    terms = info.get("terminals", [])
    if (
        channel
        or reply.get("id") != 1
        or not info.get("channel")
        or len(terms) != 1
        or not same_process(terms[0], expected, address)
    ):
        return refusal(
            "The receiving agent changed. Check the destination before sending again."
        )
    term = terms[0]
    status = term.get("status") or {}
    state = status.get("state")
    ready = state in ("idle", "done")
    forced = params.get("force")
    prompt_changed = any(
        status.get(key) != expected.get(key) for key in ("state", "kind")
    )
    if forced and prompt_changed:
        return refusal(
            "The question changed. Check the current prompt before answering."
        )
    turn = expected.get("turn")
    if turn is not None and term.get("turn") != turn:
        if (
            not forced
            and expected.get("state") == "working"
            and type(turn) is int
            and term.get("turn") == turn + 1
            and ready
        ):
            raise TurnCompletedBeforeSend
        return refusal(
            "The agent turn changed. Check the conversation before sending again."
        )
    command = expected.get("command")
    if command:
        # Local menus acknowledge keys without starting the turn terminal.send waits for.
        if command == "edit" and (state in ("working", "error") or not status):
            ready = bool(status or expected.get("name"))
        if not ready or prompt_changed or forced or params.get("if", state) != state:
            return refusal("The agent changed before the command could be entered.")
        keys = ["space" if c == " " else c for c in params["text"]]
        if command != "edit":
            keys.append("enter")
        payload = request("terminal.keys", {"terminal": address, "keys": keys}, 2)
    else:
        payload = request("terminal.send", params, 2)
    if len(payload) > MAX_FRAME:
        return refusal("The message exceeds Herdr's 16 MiB frame limit.")
    # Agent exit need not change a foreground shell.
    if expected.get("owner"):
        watch = watch_owner(address, expected["owner"], expected.get("windows"))
        write(out, request("machine.exec", watch, 3))
    marker = Path(expected["cancel"]) if expected.get("cancel") else None
    if checkpoint(marker) == b"":
        return PROMPT_CHANGED
    write(out, payload)
    with cancellations(out, marker) as (lock, cancel):
        pending = b""
        while True:
            channel, data = read(stream)
            if not channel:
                reply = json.loads(data)
                if reply.get("id") == 2:
                    if (
                        marker
                        and (reply.get("error", {}).get("data") or {}).get("kind")
                        == "cancelled"
                        and checkpoint(marker) == b""
                    ):
                        return PROMPT_CHANGED
                    return reply
                stop = reply.get("id") == 3
            elif channel == info["channel"]:
                # Credit counts bytes, including partial events.
                with lock:
                    write(out, struct.pack("<I", len(data)), channel, 1)
                *lines, pending = (pending + data).split(b"\n")
                stop = any(
                    changed(json.loads(line), term, command or forced)
                    for line in lines
                    if line
                )
            else:
                stop = True
            if stop:
                cancel()


def main():
    server, expected, params, path, count, *args = sys.argv[1:]
    data = json.loads(params)
    target = json.loads(expected)
    if path:
        root = Path(path)
        parts = [root / str(i) for i in range(int(count))]
        data["text"] = b"".join(p.read_bytes() for p in parts).decode()
        for part in parts:
            part.unlink()
        root.rmdir()
    else:
        (data["text"],) = args
    hc = shutil.which("hc") or shutil.which("herdr-core")
    if not hc:
        sys.exit("Cannot find hc")
    with subprocess.Popen(
        [hc, "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as client:
        try:
            if not client.stdout or not client.stdin:
                raise OSError("Cannot connect to Herdr")
            result = send(client.stdout, client.stdin, server, target, data)
        except TurnCompletedBeforeSend:
            print("turn_completed_before_send")
            sys.exit(3)
        finally:
            client.terminate()
            if target.get("cancel"):
                try:
                    Path(target["cancel"]).unlink(missing_ok=True)
                except OSError as error:
                    print(error, file=sys.stderr)
    if type((result.get("result") or {}).get("turn")) is not int:
        error = result.get("error") or {}
        detail = {**(error.get("data") or {}), "message": error.get("message")}
        print(json.dumps({"error": detail}))
        sys.exit(1)
    print("delivered")


if __name__ == "__main__":
    main()
