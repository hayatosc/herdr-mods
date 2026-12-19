import base64
import hashlib
import json
import os
import re
import stat
import sys
import tempfile
import time
import zlib
from contextlib import closing, contextmanager, suppress
from os.path import (
    basename,
    dirname,
    getmtime,
    isfile,
    join,
    normcase,
    normpath,
    splitext,
)
from pathlib import Path

REQ = json.loads(sys.argv[1])

# Remote hc exec wraps stdout in base64 and JSON inside Herdr's 8 MiB limit.
REPLY_PAGE = 5 * 1024 * 1024
REPLY_NAME = re.compile(r"reply-[A-Za-z0-9_-]+\.part")
FEED_LIMIT = 1024 * 1024


def _json_text(value):
    # CLI logs can contain unpaired surrogates after UTF-16 truncation.
    return re.sub(r"[\ud800-\udfff]", "\ufffd", json.dumps(value, ensure_ascii=False))


def _state_dir():
    root = join(os.path.expanduser("~"), ".herdr-agent-chat-state")
    os.makedirs(root, mode=0o700, exist_ok=True)
    info = os.lstat(root)
    if not stat.S_ISDIR(info.st_mode):
        raise ValueError("Unexpected state entry")
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise PermissionError("State dir must be private to its owner")
    return root


def _sweep_transfers(root, feed_key=None):
    # The app can close or lose the first page before learning the transfer name.
    now = time.time()
    for name in os.listdir(root):
        if REPLY_NAME.fullmatch(name) or (
            feed_key
            and name.startswith("feed-")
            and not name.startswith("feed-" + feed_key + ".")
        ):
            path = join(root, name)
            with suppress(OSError):
                if now - os.lstat(path).st_mtime > 3600:
                    os.unlink(path)


def _write_ckpt(cpath, ckpt):
    d = dirname(cpath)
    try:
        fd, tmp = tempfile.mkstemp(prefix="chk-", suffix=".part", dir=d)
        try:
            with os.fdopen(fd, "wb") as s:
                s.write(json.dumps(ckpt, separators=(",", ":")).encode("ascii"))
            os.replace(tmp, cpath)
        except BaseException:
            with suppress(OSError):
                os.unlink(tmp)
        files = []
        for name in os.listdir(d):
            if name.startswith("chk-") and name.endswith(".json"):
                fp = join(d, name)
                with suppress(OSError):
                    files.append((getmtime(fp), fp))
        if len(files) > 16:
            files.sort(reverse=True)
            for _, old in files[16:]:
                with suppress(OSError):
                    os.unlink(old)
    except Exception:
        pass


def _run_feed(req):
    import contextlib
    import io

    feed = req.pop("feed")
    req.pop("pageReply", None)
    key, me = str(feed.get("key", "")), str(feed.get("id", ""))
    if not re.fullmatch(r"[0-9a-f]{8,64}", key) or not re.fullmatch(
        r"[0-9a-z-]{1,64}", me
    ):
        raise ValueError("Invalid feed")
    root = _state_dir()
    base = join(root, "feed-" + key)
    owner = base + ".owner"

    def put(path, text):
        tmp = f"{path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf8") as stream:
            stream.write(text)
        os.replace(tmp, path)

    def owned():
        try:
            with open(owner, encoding="utf8") as stream:
                return stream.read() == me
        except OSError:
            return False

    put(owner, me)
    _sweep_transfers(root, key)
    with open(__file__, encoding="utf8") as stream:
        code = compile(stream.read(), __file__, "exec")
    deadline = time.monotonic() + min(max(float(feed.get("seconds") or 0), 1), 600)
    watch = req.get("watch") or {}
    paths, sig = watch.get("paths") or [], watch.get("sig")
    entries, seq = [], 0
    needs_read = False
    memo = {}

    def flush():
        import marshal

        for cpath, (blob, dirty) in list(memo.items()):
            if dirty:
                _write_ckpt(cpath, marshal.loads(blob))
                memo[cpath] = (blob, False)

    while time.monotonic() < deadline and owned():
        left = deadline - time.monotonic()
        req["watch"] = {
            "paths": paths,
            "sig": sig,
            "timeoutMs": int(min(left, 5) * 1000),
        }
        out = io.StringIO()
        sys.argv = [__file__, json.dumps(req)]
        with contextlib.redirect_stdout(out):
            ns = {
                "__name__": "__main__",
                "__file__": __file__,
                "_FEED_CHILD": True,
                "_FEED_MEMO": memo,
                "_FEED_OWNER": owner,
                "_FEED_OWNED": owned,
            }
            with suppress(SystemExit):
                exec(code, ns)
        try:
            res = json.loads(out.getvalue())
        except ValueError:
            res = {"ok": False, "error": "feed extraction failed"}
        if res.get("watchPaths") is not None:
            paths, sig = res["watchPaths"], res.get("watchSig")
        if res.get("idle"):
            flush()
            continue
        seq += 1
        now = time.monotonic()
        entries.append(
            {"seq": seq, "prevRev": req.get("prevRev"), "result": res, "at": now}
        )
        # readTextFile's 1 MiB limit includes the UTF-8 envelope.
        entries = [e for e in entries[-32:] if now - e["at"] < 3] or entries[-1:]
        while True:
            text = _json_text({"id": me, "entries": entries})
            if len(text) <= FEED_LIMIT // 4 or len(text.encode("utf8")) <= FEED_LIMIT:
                break
            if len(entries) == 1:
                needs_read = True
                break
            entries.pop(0)
        if needs_read or not owned():
            break
        put(base + ".log", text)
        put(
            base + ".head",
            text[:-1] + f',"seq":{seq}}}'
            if len(text) < 65536
            else json.dumps({"id": me, "seq": seq}),
        )
        if not res.get("ok"):
            break
        if res.get("sessionId"):
            req["prevSessionId"] = res["sessionId"]
            req["prevSessionPath"] = res.get("sessionPath") or req.get(
                "prevSessionPath"
            )
        if res.get("rev"):
            req["prevRev"] = res["rev"]
        if res.get("progressRev"):
            req["progressRev"] = res["progressRev"]
        if "progressSource" in res:
            req["progressSource"] = res["progressSource"]
        req["allowDelta"] = bool(req.get("prevSessionId") and req.get("prevRev"))
    flush()
    if owned():
        for suffix in (".log", ".head", ".owner"):
            with suppress(OSError):
                os.unlink(base + suffix)
    print(json.dumps({"ok": True, "feedEnded": True, "needsRead": needs_read}))
    sys.exit(0)


if isinstance(REQ.get("feed"), dict) and not globals().get("_FEED_CHILD"):
    _run_feed(REQ)


def _wal_commit(wal):
    # SQLite publishes committed frames in the first 48 bytes of the WAL index
    # after writing the WAL. Its mtime need not change on a memory-mapped write.
    index = wal[:-3] + "shm"
    with suppress(OSError):
        if stat.S_ISREG(os.lstat(index).st_mode):
            with open(index, "rb", buffering=0) as stream:
                return hashlib.blake2s(stream.read(48), digest_size=8).hexdigest()
    return "-"


# Concurrent writes must invalidate the pre-read signature.
def _watch_sig(paths):
    parts = []
    for path in paths:
        try:
            st = os.stat(path)
            parts.append(f"{st.st_size}:{st.st_mtime_ns}:{st.st_ino}")
            if path.endswith("-wal") and REQ.get("agent") in ("codex", "opencode"):
                parts.append(_wal_commit(path))
        except OSError:
            parts.append("-")
    return "|".join(parts)


def _inotify(paths):
    # Only the stat signature identifies a revision.
    if not sys.platform.startswith("linux"):
        return None
    try:
        import ctypes

        libc = ctypes.CDLL(None, use_errno=True)
        fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if fd < 0:
            return None
        # MODIFY ATTRIB CLOSE_WRITE MOVED_FROM MOVED_TO CREATE DELETE DELETE_SELF MOVE_SELF
        mask = 0x2 | 0x4 | 0x8 | 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | 0x800
        if (
            sum(libc.inotify_add_watch(fd, os.fsencode(p), mask) >= 0 for p in paths)
            == 0
        ):
            os.close(fd)
            return None
        return fd
    except Exception:
        return None


def _wait_for_change(paths, sig, deadline):
    import select

    owner, owned = globals().get("_FEED_OWNER"), globals().get("_FEED_OWNED")
    # Ownership changes wake a sleeping reader but are not transcript revisions.
    fd = _inotify([*paths, owner] if owner else paths)
    try:
        while True:
            left = deadline - time.monotonic()
            if left <= 0 or (owned and not owned()):
                return sig
            if fd is None:
                time.sleep(min(left, 0.1))
            elif select.select([fd], [], [], min(left, 1.0))[0]:
                with suppress(OSError):
                    os.read(fd, 65536)
            current = _watch_sig(paths)
            if current != sig:
                return current
    finally:
        if fd is not None:
            os.close(fd)


_EXTRA_WATCH_PATHS = []
_WATCH_LIMIT = 256
_WATCH = REQ.get("watch") if isinstance(REQ.get("watch"), dict) else None
_WATCH_PATHS = [
    p
    for p in (_WATCH or {}).get("paths") or []
    if isinstance(p, str) and os.path.isabs(p)
][:_WATCH_LIMIT]
WATCH_SIG = _watch_sig(_WATCH_PATHS) if _WATCH_PATHS else None
if _WATCH and _WATCH_PATHS and _WATCH.get("sig") == WATCH_SIG:
    _deadline = (
        time.monotonic()
        + min(max(float(_WATCH.get("timeoutMs") or 0), 0), 60000) / 1000
    )
    WATCH_SIG = _wait_for_change(_WATCH_PATHS, WATCH_SIG, _deadline)
    if WATCH_SIG == _WATCH["sig"]:
        print(
            json.dumps(
                {
                    "ok": True,
                    "idle": True,
                    "watchSig": WATCH_SIG,
                    "watchPaths": _WATCH_PATHS,
                }
            )
        )
        sys.exit(0)


def process_start_ticks(pid):
    stat = (Path("/proc") / str(pid) / "stat").read_text()
    return int(stat.rsplit(")", 1)[1].split()[19])


def process_start_ms(pid):
    if not isinstance(pid, int) or pid <= 0:
        return 0
    if sys.platform != "win32":
        try:
            ticks = process_start_ticks(pid)
            boot = next(
                line.split()[1]
                for line in Path("/proc/stat").read_text().splitlines()
                if line.startswith("btime ")
            )
            return int((int(boot) + ticks / os.sysconf("SC_CLK_TCK")) * 1000)
        except (OSError, ValueError, IndexError, StopIteration, AttributeError):
            return 0
    from ctypes import WinDLL, byref, c_uint64
    from ctypes.wintypes import HANDLE

    kernel = WinDLL("kernel32")
    kernel.OpenProcess.restype = HANDLE
    query_limited_information = 0x1000
    process = HANDLE(kernel.OpenProcess(query_limited_information, False, pid))
    if not process:
        return 0
    try:
        # GetProcessTimes returns FILETIME values in 100 ns ticks since 1601.
        created, exited, system, user = (c_uint64() for _ in range(4))
        if not kernel.GetProcessTimes(
            process, byref(created), byref(exited), byref(system), byref(user)
        ):
            return 0
        return created.value // 10000 - 11644473600000
    finally:
        kernel.CloseHandle(process)


AGENT = REQ.get("agent")
CHECKPOINT_VERSION = {
    "codex": 9,
    "claude": 7,
    "grok": 6,
    "copilot": 7,
    "pi": 6,
    "antigravity": 4,
}.get(AGENT, 3)
CWD = normpath(REQ["cwd"]) if REQ.get("cwd") else ""
PID = REQ.get("pid")
HINT = (REQ.get("conversationHint") or "").lower()
FPS = [f for f in (REQ.get("fingerprint") or []) if f]
SEL_ID = REQ.get("selectedSessionId")
OUTPUT_PAGE = REQ.get("outputPage") or {}
OUTPUT_PAGE_SIZE = 4096
ACTIVITY_PAGE = REQ.get("activityPage") or {}
ACTIVITY_PAGE_SIZE = 64
INLINE_ACTIVITY_LIMIT = 32
DETAIL_PAGE = ACTIVITY_PAGE or OUTPUT_PAGE
captured_output_page = None
SEARCH = REQ.get("searchHistory")
SYNC = {} if SEARCH or DETAIL_PAGE else REQ
PREV_REV = SYNC.get("prevRev")
PREV_PATH = SYNC.get("prevSessionPath")
PREV_SID = SYNC.get("prevSessionId")
ALLOW_DELTA = bool(SYNC.get("allowDelta"))
MAX_TURNS = int(REQ.get("maxTurns") or 40)
# A shell terminal can predate the agent launched inside it.
CREATED_MS = max(REQ.get("createdMs") or 0, process_start_ms(PID))
IS_RESUMED = bool(REQ.get("isResumed"))
RESET_AT = REQ.get("resetAt")
CLEARED_SESSIONS = set(REQ.get("clearedSessions") or [])
LAUNCH_ID = REQ.get("launchSessionId")
if not isinstance(LAUNCH_ID, str) or not re.fullmatch(
    r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", LAUNCH_ID
):
    LAUNCH_ID = None


class AbortIncremental(Exception):
    pass


def _write_reply_page(name, offset, data):
    end = min(REPLY_PAGE, len(data))
    while end < len(data) and data[end] & 0xC0 == 0x80:
        end -= 1
    chunk = data[:end]
    units = len(chunk.decode("utf8").encode("utf-16-le")) // 2
    cursor = offset + end if end < len(data) else 0
    sys.stdout.buffer.write(f"\x1e{name} {cursor} {units}\n".encode("ascii"))
    sys.stdout.buffer.write(chunk)


def _read_reply(name, offset):
    if not REPLY_NAME.fullmatch(name):
        raise ValueError("Invalid history transfer")
    path = join(_state_dir(), name)
    if offset is None:
        with suppress(FileNotFoundError):
            os.unlink(path)
        return
    if type(offset) is not int or offset <= 0:
        raise ValueError("Invalid history offset")
    with _owned_reader(path) as stream:
        stream.seek(offset)
        data = stream.read(REPLY_PAGE + 1)
    if len(data) <= REPLY_PAGE:
        os.unlink(path)
    _write_reply_page(name, offset, data)


@contextmanager
def _owned_reader(path, *, private=True):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0)
    )
    before = os.lstat(path)
    if not stat.S_ISREG(before.st_mode):
        raise PermissionError("Expected a regular state file")
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not os.path.samestat(before, info) or not stat.S_ISREG(info.st_mode):
            raise PermissionError("State file changed")
        if os.name == "posix" and (
            info.st_uid != os.getuid() or (private and info.st_mode & 0o077)
        ):
            raise PermissionError("Unexpected state file permissions")
        yield stream


if "readReply" in REQ:
    _read_reply(REQ["readReply"], REQ.get("offset"))
    sys.exit(0)


def _chk_path(agent, path, ino):
    digest = hashlib.sha256(
        f"{agent}:{path}:{ino}".encode("utf-8", "surrogatepass")
    ).hexdigest()[:24]
    return join(_state_dir(), f"chk-{digest}.json")


def _tail_hex(path, offset):
    if offset <= 0:
        return ""
    start = max(0, offset - 64)
    with open(path, "rb") as f:
        f.seek(start)
        tail = f.read(offset - start)
    return tail.hex() if tail.endswith(b"\n") else ""


def _load_ckpt(agent, path, st):
    if (OUTPUT_PAGE and agent != "codex") or SEARCH or str(path).endswith(".zst"):
        return None, None

    try:
        cpath = _chk_path(agent, str(path), st.st_ino)
    except Exception:
        return None, None
    try:
        memo = globals().get("_FEED_MEMO")
        if memo is not None and cpath in memo:
            import marshal

            ckpt = marshal.loads(memo[cpath][0])
        else:
            with _owned_reader(cpath) as s:
                version = re.match(rb'\{\s*"v"\s*:\s*(\d+)\s*,', s.peek(48)[:48])
                if version and int(version[1]) != CHECKPOINT_VERSION:
                    return None, cpath
                ckpt = json.loads(s.read().decode("utf-8"))
        if (
            not isinstance(ckpt, dict)
            or ckpt.get("v") != CHECKPOINT_VERSION
            or ckpt.get("agent") != agent
        ):
            return None, cpath
        if ckpt.get("path") != str(path) or ckpt.get("ino") != st.st_ino:
            return None, cpath
        offset = ckpt.get("offset")
        if type(offset) is not int or offset <= 0 or st.st_size < offset:
            return None, cpath
        if (
            offset == st.st_size
            and ckpt.get("mtimeNs", st.st_mtime_ns) != st.st_mtime_ns
        ):
            return None, cpath
        if int(ckpt.get("maxTurns") or 0) < MAX_TURNS:
            return None, cpath
        tail_hex = _tail_hex(path, offset)
        if not tail_hex or tail_hex != ckpt.get("tailHex"):
            return None, cpath
        return ckpt, cpath
    except Exception:
        return None, cpath


def _save_ckpt(cpath, ckpt):
    if not cpath or not ckpt or ckpt.get("offset", 0) <= 0:
        return
    memo = globals().get("_FEED_MEMO")
    if memo is not None:
        # Marshal v2 prevents the restored window from aliasing mutable turns.
        import marshal

        memo[cpath] = (marshal.dumps(ckpt, 2), True)
        return
    _write_ckpt(cpath, ckpt)


def as_dict(value):
    return value if isinstance(value, dict) else {}


def as_list(value):
    return value if isinstance(value, list) else []


def as_text(value):
    return value if isinstance(value, str) else ""


def _json_row(line):
    try:
        return as_dict(json.loads(line))
    except (ValueError, TypeError, RecursionError):
        return {}


def _read_jsonl(path, offset, end):
    tail = _tail_hex(path, end)

    def lines():
        with open(path, "rb") as stream:
            stream.seek(offset)
            remaining = end - offset
            while remaining > 0:
                line = stream.readline(remaining)
                if not line:
                    raise OSError("Session changed while reading history")
                remaining -= len(line)
                yield line

    # A complete JSON value may precede its newline. Only persist state at a record boundary.
    return lines(), end if tail else 0, tail


class TurnState:
    def __init__(self, ckpt=None):
        self.keep = max(MAX_TURNS + 4, 48) if ckpt is not None else None
        saved = ckpt or {}
        self.turns = list(saved.get("turns") or [])
        self.total_turns = int(saved.get("totalTurns") or 0)
        self.first_user = saved.get("firstUser")
        self.cur = saved.get("cur")
        self.pending_older = set(saved.get("pendingOlder") or [])
        blocks = (self.cur or {}).get("raw_blocks") or []
        items = {
            i: block["item"]
            for i, block in enumerate(blocks)
            if block.get("kind") == "activity" and "item" in block
        }
        self.pending = {
            cid: items[i]
            for cid, i in (saved.get("pendingCur") or {}).items()
            if i in items
        }
        self.agy_calls = {
            name: [items[i] for i in indices if i in items]
            for name, indices in (saved.get("agyCalls") or {}).items()
        }

    def _trim(self):
        if self.keep is not None and len(self.turns) > self.keep:
            del self.turns[: -self.keep]

    def finalize_cur(self):
        if self.cur is not None:
            if finalize_assistant(self.turns, self.cur, self.total_turns):
                self.total_turns += 1
                self._trim()
            self.cur = None
            if self.keep is not None and self.pending:
                self.pending_older.update(self.pending.keys())
                self.pending.clear()
            self.agy_calls.clear()

    def add_user(self, text, *, explicit_id=None, **fields):
        self.finalize_cur()
        row = {
            "id": explicit_id or f"u-{self.total_turns}",
            "role": "user",
            "text": text,
            **fields,
        }
        self.turns.append(row)
        self.total_turns += 1
        if self.first_user is None:
            self.first_user = row
        self._trim()
        return row

    def title(self, fallback=None):
        text = (self.first_user or {}).get("text")
        return text[: 48 if fallback else 64] if text else fallback

    def ensure_cur(self, model=None, ts=None, native_id=None):
        self.cur = ensure_assistant(self.cur, model, ts, native_id)
        return self.cur

    def get_pending(self, cid, *, remove=False):
        if not isinstance(cid, str):
            return None
        if cid in self.pending_older:
            raise AbortIncremental()
        return self.pending.pop(cid, None) if remove else self.pending.get(cid)

    def has_pending(self, cid):
        return isinstance(cid, str) and (
            cid in self.pending or cid in self.pending_older
        )

    def snapshot_for_ckpt(self, *, freeze=False):
        keep_n = max(MAX_TURNS + 4, 48)
        current = self.cur
        if freeze:
            # A partial Codex record can still extend the current turn after the checkpoint boundary.
            import copy

            current = copy.deepcopy(current)
        pending_cur = {}
        older = set(self.pending_older)
        agy = {}
        blocks = (self.cur.get("raw_blocks") or []) if self.cur else []
        by_id = {
            id(b["item"]): i
            for i, b in enumerate(blocks)
            if b.get("kind") == "activity" and "item" in b
        }
        for cid, item in self.pending.items():
            if id(item) in by_id:
                pending_cur[cid] = by_id[id(item)]
            else:
                older.add(cid)
        if self.cur:
            for k, items in self.agy_calls.items():
                idxs = [by_id[id(it)] for it in items if id(it) in by_id]
                if idxs:
                    agy[k] = idxs
        return {
            "turns": self.turns[-keep_n:],
            "totalTurns": self.total_turns,
            "firstUser": self.first_user,
            "cur": current,
            "pendingCur": pending_cur,
            "pendingOlder": list(older),
            "agyCalls": agy,
        }


def _checkpoint(offset, tail, model, **fields):
    return {"offset": offset, "tailHex": tail, "model": model, **fields}


def _finish_page_and_ckpt(
    state, path, st, rev, sid, prev_ckpt, cpath, ckpt_meta=None, snapshot=None
):
    saved = None
    turns = state.turns
    if cpath and not DETAIL_PAGE and ckpt_meta and ckpt_meta.get("offset", 0) > 0:
        saved = snapshot or state.snapshot_for_ckpt()
        # Current-turn tool results can still change, even after a new text block.
        saved["turns"] = visible_messages(saved["turns"], archive=True)
        saved.update(ckpt_meta)
        if snapshot is None:
            turns = saved["turns"]
    resp_turns = list(turns)
    added = finalize_assistant(resp_turns, state.cur, state.total_turns)
    resp_total = state.total_turns + (1 if added else 0)
    page = history_page(
        resp_turns,
        first_user=state.first_user,
        total_turns=resp_total,
        codex_source=path if AGENT == "codex" and state.keep is not None else None,
    )
    if saved is not None:
        _save_ckpt(
            cpath,
            {
                "v": CHECKPOINT_VERSION,
                "agent": AGENT,
                "path": str(path),
                "ino": st.st_ino,
                "mtimeNs": st.st_mtime_ns,
                "rev": rev,
                "maxTurns": MAX_TURNS,
                "hasEarlier": page["hasEarlier"],
                "window": page["messages"],
                **saved,
            },
        )
    if (
        ALLOW_DELTA
        and prev_ckpt
        and PREV_REV
        and PREV_REV == prev_ckpt.get("rev")
        and PREV_SID == sid
        and prev_ckpt.get("maxTurns") == MAX_TURNS
    ):
        prev_w = prev_ckpt.get("window") or []
        new_w = page["messages"]
        if not new_w:
            drop_head = len(prev_w)
            keep_count = 0
        else:
            first_id = new_w[0].get("id")
            drop_head = next(
                (i for i, m in enumerate(prev_w) if m.get("id") == first_id), None
            )
            keep_count = 0
            if drop_head is not None:
                limit = min(len(prev_w) - drop_head, len(new_w))
                while (
                    keep_count < limit
                    and prev_w[drop_head + keep_count] == new_w[keep_count]
                ):
                    keep_count += 1
        if drop_head is not None and keep_count > 0:
            rest = new_w[keep_count:]
            # The running turn is one message that grows a block at a time; resend
            # only its changed tail, which keeps a long turn's update small.
            keep_blocks = 0
            if rest and drop_head + keep_count < len(prev_w):
                old_m, new_m = prev_w[drop_head + keep_count], rest[0]
                old_b, new_b = old_m.get("blocks"), new_m.get("blocks")
                if (
                    old_m.get("id") == new_m.get("id")
                    and isinstance(old_b, list)
                    and isinstance(new_b, list)
                ):
                    limit = min(len(old_b), len(new_b))
                    while (
                        keep_blocks < limit and old_b[keep_blocks] == new_b[keep_blocks]
                    ):
                        keep_blocks += 1
                    if keep_blocks:
                        rest = [{**new_m, "blocks": new_b[keep_blocks:]}] + rest[1:]
            delta_page = {
                "delta": True,
                "dropHead": drop_head,
                "keepCount": keep_count,
                "messages": rest,
                "hasEarlier": page["hasEarlier"],
            }
            if keep_blocks:
                delta_page["keepBlocks"] = keep_blocks
            if "firstUser" in page and not prev_ckpt.get("hasEarlier"):
                delta_page["firstUser"] = page["firstUser"]
            return delta_page
    return page


def short(s, limit=90):
    s = " ".join(str(s or "").split()).strip('"').strip("'")
    return s if len(s) <= limit else s[: limit - 1] + "…"


def object_rows(value):
    for row in as_list(value):
        if isinstance(row, dict):
            yield row


def fmt_tool(name, args):
    if isinstance(args, str):
        return f"{name} {short(args, 70)}".strip() if args else str(name)
    if not isinstance(args, dict):
        return str(name)
    for k in (
        "toolSummary",
        "CommandLine",
        "command",
        "cmd",
        "Path",
        "file_path",
        "filePath",
        "path",
        "pattern",
        "query",
        "url",
        "Description",
    ):
        if args.get(k):
            return f"{name} {short(args[k], 72)}"
    for v in args.values():
        if isinstance(v, str) and v.strip():
            return f"{name} {short(v, 72)}"
    return str(name)


def tool_detail(args):
    if args is None:
        return None
    if isinstance(args, str):
        s = args.strip()
    else:
        s = json.dumps(args, ensure_ascii=False, indent=2)
    return s[:900] + ("…" if len(s) > 900 else "") if s else None


def plan_steps(key, args):
    if key not in ("update_plan", "todowrite") or not isinstance(args, dict):
        return None
    rows = args.get("plan") if key == "update_plan" else args.get("todos")
    steps = []
    for row in object_rows(rows):
        label = row.get("step") or row.get("content")
        if not isinstance(label, str) or not label.strip():
            continue
        status = row.get("status")
        if status not in ("pending", "in_progress", "completed", "cancelled"):
            status = "unknown"
        steps.append({"label": label.strip(), "status": status})
    return steps


# In a saved result OSC (links, titles, progress) ends at BEL or ST. The
# other string controls end at ST only. A new escape restarts parsing, and
# a clipped control must not hide the next line of a log.
RESULT_CONTROLS = re.compile(
    r"(?:\x1b\]|\x9d)[^\x07\x18\x1a\x1b\x9c\r\n]*(?:\x1b\\|[\x07\x18\x1a\x9c])?"
    r"|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x18\x1a\x1b\x9c\r\n]*(?:\x1b\\|[\x18\x1a\x9c])?"
    r"|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?"
    r"|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]"
)

RESULT_CURSOR_UP = re.compile(r"(?:\x1b\[|\x9b)\d{0,4}A")
RESULT_ERASE_LINE = re.compile(r"^\r*(?:\x1b\[|\x9b)2K")
RESULT_FRAME = re.compile(r"^\r*(?:\x1b\[|\x9b)(\d{0,4})A\r*(?:\x1b\[|\x9b)2K")
RESULT_HAS_CTRL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")


def result_text(output):
    if ("\x1b" in output or "\x9b" in output) and RESULT_CURSOR_UP.search(output):
        # A CLI can repaint several progress lines in one saved tool result.
        # Only replace a whole frame when each of its rows is explicitly erased.
        # Strip OSC and other controls before interpreting cursor instructions.
        def keep_redraw(match):
            control = match.group()
            return (
                control
                if RESULT_CURSOR_UP.fullmatch(control)
                or RESULT_ERASE_LINE.fullmatch(control)
                else ""
            )

        source = (
            RESULT_CONTROLS.sub(keep_redraw, output).replace("\r\n", "\n").split("\n")
        )
        rows, i = [], 0
        while i < len(source):
            frame = RESULT_FRAME.match(source[i])
            if frame:
                count = int(frame[1] or 1) or 1
                if (
                    count <= len(rows)
                    and i + count <= len(source)
                    and all(
                        RESULT_ERASE_LINE.match(source[i + j]) for j in range(1, count)
                    )
                ):
                    del rows[-count:]
                    rows.append(source[i][frame.end() :])
                    rows.extend(source[i + 1 : i + count])
                    i += count
                    continue
            rows.append(source[i])
            i += 1
        output = "\n".join(rows)
    if RESULT_HAS_CTRL.search(output):
        output = RESULT_CONTROLS.sub("", output)
    output = output.replace("\r\n", "\n")
    if "\r" in output:
        output = "\n".join(
            line.rstrip("\r").rsplit("\r", 1)[-1] for line in output.split("\n")
        )
    return output.strip()


def output_page_text(output, offset):
    size = OUTPUT_PAGE_SIZE
    total = len(output)
    start = 0
    # Offsets identify fixed page numbers, even when a page ends at a newline.
    for slot in range(0, offset + 1, size):
        end = min(total, start + size)
        if end < total:
            remaining = (total - slot - 1) // size
            earliest = max(start + size // 2, total - remaining * size)
            split = output.rfind("\n", earliest - 1, end)
            if split >= 0:
                end = split + 1
        if slot == offset:
            return output[start:end]
        start = end


def text_blocks(content, kinds=("text",)):
    for block in object_rows(content):
        if (kinds is None or block.get("type") in kinds) and isinstance(
            block.get("text"), str
        ):
            yield block["text"]


def attach_result(item, output, status="returned", answers=None):
    global captured_output_page
    if item is None:
        return
    if isinstance(output, list):
        # Text blocks only. Tool responses can also contain base64 images and documents.
        output = "\n".join(text_blocks(output, ("text", "input_text", "output_text")))
    if item.get("questions") and status in ("returned", "completed"):
        obj = _json_row(output) if isinstance(output, str) else as_dict(output)
        if item.get("async") and obj.get("accepted") is True:
            return
        answers = answers or obj.get("answers") or obj.get("answer")
        if (
            not answers
            and isinstance(output, str)
            and output.startswith("User answered: ")
        ):
            answers = output[len("User answered: ") :]
        for i, question in enumerate(item["questions"]):
            if isinstance(answers, dict):
                value = answers.get(question.get("id")) or answers.get(question["text"])
            elif isinstance(answers, list) and i < len(answers):
                value = answers[i]
            else:
                value = answers if len(item["questions"]) == 1 else None
            if isinstance(value, dict):
                value = value.get("answers")
            if isinstance(value, str):
                value = [value]
            texts = [s for s in as_list(value) if isinstance(s, str) and s.strip()]
            if texts:
                question["answers"] = texts
    if not isinstance(output, str):
        output = ""
    output = result_text(output)
    result = {"status": status, "text": output}
    if len(output) > 1200:
        digest = hashlib.sha256(output.encode("utf-8", "surrogatepass")).hexdigest()
        result.update(
            text=output[:720] + "\n…\n" + output[-440:], ref=digest, length=len(output)
        )
        offset = OUTPUT_PAGE.get("offset")
        if (
            captured_output_page is None
            and OUTPUT_PAGE.get("ref") == digest
            and type(offset) is int
            and 0 <= offset < len(output)
            and offset % OUTPUT_PAGE_SIZE == 0
        ):
            captured_output_page = {
                "text": output_page_text(output, offset),
                "offset": offset,
                "size": OUTPUT_PAGE_SIZE,
                "length": len(output),
                "ref": digest,
            }
    item["result"] = result


def markdown(text):
    return {"kind": "markdown", "text": text}


def activity(item):
    return {"kind": "activity", "item": item}


def thought(text):
    return activity({"kind": "thinking", "title": "Thought", "detail": text[:1200]})


def record_call(cur, pending, call_id, name, args):
    item = tool_activity(name, args)
    cur["raw_blocks"].append(activity(item))
    if isinstance(call_id, str) and call_id:
        pending[call_id] = item
        if AGENT == "codex" and item.get("async"):
            item["_request"] = call_id
    return item


def edit_preview(key, args):
    # The tool's requested edit, including calls still awaiting approval.
    if key not in (
        "apply_patch",
        "edit",
        "multiedit",
        "edit_file",
        "replace_file_content",
        "multi_replace_file_content",
    ):
        return None
    if isinstance(args, str) and args.startswith("*** Begin Patch"):
        args = {"patch": args}
    if not isinstance(args, dict):
        return None
    files, lines = [], []
    if key == "apply_patch":
        patch = args.get("patch") or args.get("patchText") or args.get("input")
        if not isinstance(patch, str) or not patch.startswith("*** Begin Patch"):
            return None
        for line in patch.splitlines()[1:]:
            header = re.match(r"^\*\*\* (?:Update|Add|Delete) File: (.+)$", line)
            if header:
                files.append(header[1])
                lines.append("@@ " + header[1])
            elif line.startswith((" ", "+", "-", "@@")):
                lines.append(line)
            elif line.startswith("*** Move to: "):
                lines.append("@@ " + line[4:])
    else:
        path = (
            args.get("file_path")
            or args.get("filePath")
            or args.get("path")
            or args.get("TargetFile")
        )
        if not isinstance(path, str):
            return None
        files.append(path)
        edits = args.get("edits") or args.get("ReplacementChunks") or [args]
        for edit in object_rows(edits):
            old = edit.get("old_string", edit.get("oldText", edit.get("TargetContent")))
            new = edit.get(
                "new_string", edit.get("newText", edit.get("ReplacementContent"))
            )
            if not isinstance(old, str) or not isinstance(new, str):
                continue
            if max(len(old), len(new)) > 80000:
                return None
            import difflib

            hunk = list(
                difflib.unified_diff(
                    old.splitlines(), new.splitlines(), n=2, lineterm=""
                )
            )
            # Excerpt-relative coordinates are not file line numbers.
            lines.extend("@@" if line.startswith("@@") else line for line in hunk[2:])
    if not files or not lines:
        return None
    return {
        "file": files[0] if len(files) == 1 else f"{len(files)} files",
        "added": sum(line.startswith("+") for line in lines),
        "removed": sum(line.startswith("-") for line in lines),
        "lines": [line[:200] + ("…" if len(line) > 200 else "") for line in lines[:36]],
        "hidden": max(0, len(lines) - 36),
    }


def copilot_fields(args):
    fields = as_dict(as_dict(args.get("requestedSchema")).get("properties"))
    for name, field in fields.items():
        if not isinstance(field, dict):
            continue
        spec = as_dict(field.get("items")) if field.get("type") == "array" else field
        labels = as_list(spec.get("enumNames"))
        options = [
            as_text(labels[i])
            if i < len(labels) and as_text(labels[i])
            else as_text(value)
            for i, value in enumerate(as_list(spec.get("enum")))
        ]
        if not options:
            options = [
                as_text(v.get("title")) or as_text(v.get("const"))
                for v in object_rows(spec.get("oneOf") or spec.get("anyOf"))
            ]
        if field.get("type") == "boolean":
            options = ["Yes", "No"]
        yield {
            "title": as_text(field.get("title")) or name,
            "id": name,
            "description": as_text(field.get("description")),
            "options": options,
        }


def copilot_answers(item, result):
    fields = (item or {}).get("questions")
    if not fields:
        return None
    details = as_text(result.get("detailedContent"))
    if not details.startswith("User responded:\n"):
        content = as_text(result.get("content"))
        if len(fields) == 1 and content.startswith("User responded: "):
            return content.removeprefix("User responded: ")
        return None
    remaining = details.removeprefix("User responded:")
    answers = {}
    for index, q in enumerate(fields):
        marker = "\n" + q["text"] + ": "
        if not remaining.startswith(marker):
            return None
        value = remaining[len(marker) :]
        if index + 1 < len(fields):
            marker = "\n" + fields[index + 1]["text"] + ": "
            value, divider, rest = value.partition(marker)
            remaining = divider + rest
        answers[q["id"]] = value
    return answers


def question_rows(kind, args):
    if kind not in (
        "request_user_input",
        "request_user_input_async",
        "askuserquestion",
        "ask_user_question",
        "ask_user",
        "askuser",
        "question",
        "ask_question",
        "questionnaire",
        "ask",
    ) or not isinstance(args, dict):
        return []
    questions_field = args.get("questions")
    if kind == "ask_question" and isinstance(questions_field, str):
        try:
            questions_field = json.loads(questions_field)
        except (ValueError, RecursionError):
            return []
    rows = (
        copilot_fields(args)
        if kind == "ask_user" and "requestedSchema" in args
        else object_rows(questions_field or [args])
    )
    questions = []
    for row in rows:
        text = (
            as_text(row.get("question"))
            or as_text(row.get("title"))
            or as_text(row.get("prompt"))
        )
        if not text.strip():
            continue
        options = []
        for choice in as_list(row.get("options") or row.get("choices")):
            label = as_text(choice) or as_text(as_dict(choice).get("label"))
            if label.strip():
                options.append(
                    {
                        "label": label,
                        "description": as_text(as_dict(choice).get("description")),
                    }
                )
        question = {"id": as_text(row.get("id")), "text": text, "options": options}
        if as_text(row.get("description")):
            question["description"] = row["description"]
        questions.append(question)
    return questions


def tool_activity(name, args):
    # Codex can record a single tool invocation inside its JavaScript dispatcher.
    # Decode only a literal patch argument. Never evaluate the recorded program.
    if str(name).split(".")[-1] == "exec" and isinstance(args, str):
        call = re.fullmatch(
            r'\s*(?:text\(\s*)?await\s+tools\.apply_patch\(\s*("(?:[^"\\]|\\.)*")\s*\)\s*\)?\s*;?\s*',
            args,
        )
        if call:
            try:
                patch = json.loads(call[1])
            except ValueError:
                patch = None
            if isinstance(patch, str) and patch.startswith("*** Begin Patch"):
                name, args = "apply_patch", patch
    kind = str(name).lower().split(".")[-1]
    fields = args
    if isinstance(args, str):
        try:
            data = json.loads(args)
            fields = data if isinstance(data, dict) else None
        except (ValueError, RecursionError):
            fields = args
    questions = question_rows(kind, fields)
    if questions:
        prompt = as_text(as_dict(fields).get("message"))
        return {
            "kind": "tool",
            "title": str(name),
            "questions": questions,
            "async": kind == "request_user_input_async",
            **({"prompt": prompt} if prompt else {}),
        }
    steps = plan_steps(kind, fields)
    if steps is not None:
        return {"kind": "tool", "title": "Update plan", "steps": steps}
    preview = edit_preview(kind, fields)
    if preview:
        return {
            "kind": "tool",
            "category": "edit",
            "title": f"{name} · {preview['file']}",
            "patch": preview,
        }
    item = {
        "kind": "tool",
        "title": fmt_tool(name, fields),
        "detail": tool_detail(args),
    }
    if kind in ("view_file", "read", "read_file", "cat"):
        item["category"] = "read"
    elif kind in ("bash", "exec_command", "run_command", "shell", "shell_command"):
        item["category"] = "command"
    elif kind in (
        "glob",
        "grep",
        "find_by_name",
        "grep_search",
        "search_web",
        "web_search_call",
        "websearch",
    ):
        item["category"] = "search"
    return item


def tail_text(path, size=24576):
    try:
        if path.endswith(".jsonl.zst"):
            # Matching the terminal needs decompressed text. Keep only a tail
            # in memory even if the decoder cannot seek.
            with codex_stream(path) as stream:
                tail = b""
                for chunk in iter(lambda: stream.read(262144), b""):
                    tail = (tail + chunk)[-size:]
                return tail.decode("utf-8", "replace")
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            end = f.tell()
            f.seek(max(0, end - size))
            return f.read().decode("utf-8", "replace")
    except Exception:
        return ""


def codex_home():
    return profile_setting("CODEX_HOME") or join(profile_home(), ".codex")


def metadata_rows(db, sql, args):
    import sqlite3

    try:
        with closing(
            sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.15)
        ) as con:
            return con.execute(sql, args).fetchall()
    except (OSError, sqlite3.Error, ValueError):
        return []


def codex_titled_path(paths):
    title = REQ.get("codexTitle")
    if not isinstance(title, str) or not title.strip():
        return None

    # The daemon owns the descriptors. A title can only break a tie between
    # rollouts that already matched the visible turn in this directory.
    candidates = {(codex_thread_id(p), p) for p in paths}
    ids = [uid for uid, _ in candidates if uid]
    if not ids:
        return None
    db = Path(codex_home()) / "state_5.sqlite"
    rows = metadata_rows(
        db,
        "SELECT id, rollout_path FROM threads WHERE title=? AND id IN ("
        + ",".join("?" for _ in ids)
        + ")",
        (title, *ids),
    )
    return rows[0][1] if len(rows) == 1 and rows[0] in candidates else None


def pick_by_fingerprint(paths, require_match=False):
    if not paths:
        return None
    if not FPS:
        return None if require_match else paths[0]
    best, best_score = [], 0
    tail_size = min(
        262144 if AGENT == "codex" else 24576, (32 * 1024 * 1024) // len(paths)
    )
    samples = [(fp, json.dumps(fp)[1:-1]) for fp in FPS]
    for p in paths:
        buf = tail_text(p, tail_size)
        score = sum(raw in buf or encoded in buf for raw, encoded in samples)
        if score > best_score:
            best_score = score
            best = [p]
        elif score == best_score:
            best.append(p)
    if best_score > 0:
        if not require_match or len(best) == 1:
            return best[0]
        if AGENT == "codex":
            return codex_titled_path(best)
    return None if require_match else paths[0]


def predates_launch(mtime_sec):
    return (
        bool(CREATED_MS)
        and not IS_RESUMED
        and int(mtime_sec * 1000) < int(CREATED_MS) - 5000
    )


def is_fresh_stale(mtime_sec, path):
    if not predates_launch(mtime_sec):
        return False
    if FPS:
        buf = tail_text(path)
        if any(fp in buf for fp in FPS):
            return False
    return True


def codex_thread_id(path):
    filename = basename(path)
    match = re.search(
        r"-([0-9a-f-]{36})(?:_[0-9a-f-]{36})?\.jsonl(?:\.zst)?$", filename, re.I
    )
    return match[1].lower() if match else None


def codex_archive_cwds(base, paths):
    if not paths or not CWD:
        return {}

    ids = {codex_thread_id(p) for p in paths}
    ids.discard(None)
    if not ids:
        return {}
    db = Path(base).parent / "state_5.sqlite"
    rows = metadata_rows(
        db,
        "SELECT id, cwd FROM threads WHERE id IN (" + ",".join("?" for _ in ids) + ")",
        tuple(ids),
    )
    return {uid: cwd for uid, cwd in rows if isinstance(cwd, str) and cwd}


def launch_match(paths, id_for, require_match=False):
    if not LAUNCH_ID or RESET_AT:
        return pick_by_fingerprint(paths, require_match=require_match)
    if FPS:
        return pick_by_fingerprint(paths, require_match=True)
    previous = REQ.get("lastResolvedSession")
    if previous and AGENT == "codex":
        previous = codex_thread_id(previous)
    if previous and previous != LAUNCH_ID:
        return None
    matches = [path for path in paths if id_for(path) == LAUNCH_ID]
    return matches[0] if len(matches) == 1 else None


def earlier_matches(turns, search):
    # Send just the matching turns. The client finds individual occurrences
    # with native UTF-16 offsets after this inexpensive candidate filter.
    before = next(
        (i for i, turn in enumerate(turns) if turn["id"] == search.get("before")), None
    )
    phrase = search.get("query")
    if before is None or not isinstance(phrase, str) or not 0 < len(phrase) <= 256:
        return {"searchChanged": True}
    pattern = re.compile(re.escape(phrase), re.IGNORECASE)

    def values(turn):
        yield turn.get("text")
        files = turn.get("attachments") or 0
        count = len(files) if isinstance(files, list) else files
        if count:
            yield f"{count} attachment" + ("s" if count != 1 else "")
        if isinstance(files, list):
            for f in files:
                yield (f.get("name") or f.get("path")) if isinstance(f, dict) else f
        for block in turn.get("blocks") or []:
            yield block.get("text")
            for q in block.get("questions") or []:
                yield q.get("text")
                yield from q.get("answers") or []
                for choice in q.get("options") or []:
                    yield choice["label"]
                    yield choice["description"]
            for step in block.get("steps") or []:
                yield " · ".join(
                    filter(
                        None,
                        (
                            step.get("label"),
                            (step.get("status") or "").replace("_", " "),
                        ),
                    )
                )
            for item in block.get("items") or []:
                yield item.get("title")
                yield item.get("detail")
                result, patch = item.get("result") or {}, item.get("patch") or {}
                yield result.get("text")
                yield result.get("status")
                yield patch.get("file")
                yield from patch.get("lines") or []
                for step in item.get("steps") or []:
                    yield step.get("label")

    matches, context = [], {}
    more = False
    for index in range(before - 1, -1, -1):
        turn = turns[index]
        if any(
            isinstance(value, str) and pattern.search(value) for value in values(turn)
        ):
            if len(matches) == 12:
                more = True
                break
            matches.append(turn)
            adjacent = index + (1 if turn["role"] == "user" else -1)
            if 0 <= adjacent < len(turns) and turns[adjacent]["role"] != turn["role"]:
                context[turn["id"]] = turns[adjacent]
    return {
        "messages": matches[::-1],
        "matchContext": context,
        "hasEarlierMatches": more,
    }


def activity_bytes(items):
    return json.dumps(items, ensure_ascii=False, separators=(",", ":")).encode(
        "utf8", "surrogatepass"
    )


def visible_messages(messages, *, archive=False):
    # A single agent turn can contain tens of thousands of tool results.
    remaining = 128
    visible = []
    for message in reversed(messages):
        if not message.get("blocks"):
            visible.append(message)
            continue
        blocks = []
        for block in reversed(message["blocks"]):
            if "packed" in block:
                blocks.append(
                    block
                    if archive
                    else {
                        "kind": "activities",
                        "items": [],
                        "overview": block["overview"],
                    }
                )
                continue
            items = block.get("items") or []
            length = len(items)
            if length <= min(remaining, INLINE_ACTIVITY_LIMIT):
                remaining -= length
                blocks.append(block)
                continue
            if length == 1 and items[0]["kind"] == "notice":
                blocks.append(block)
                continue
            if length <= INLINE_ACTIVITY_LIMIT:
                remaining = 0
            counts = {}
            failed = rejected = 0
            for item in items:
                kind = item.get("category") or (
                    "action" if item["kind"] == "tool" else item["kind"]
                )
                counts[kind] = counts.get(kind, 0) + 1
                status = item.get("result", {}).get("status")
                failed += status == "failed"
                rejected += status == "rejected"
            data = activity_bytes(items)
            blocks.append(
                {
                    "kind": "activities",
                    "items": [],
                    **(
                        {
                            "packed": base64.b64encode(zlib.compress(data, 1)).decode(
                                "ascii"
                            )
                        }
                        if archive
                        else {}
                    ),
                    "overview": {
                        "length": length,
                        "ref": hashlib.sha256(data).hexdigest(),
                        "counts": counts,
                        "failed": failed,
                        "rejected": rejected,
                    },
                }
            )
        visible.append({**message, "blocks": blocks[::-1]})
    return visible[::-1]


def history_page(turns, first_user=None, total_turns=None, codex_source=None):
    if DETAIL_PAGE:
        turn = next((m for m in turns if m["id"] == DETAIL_PAGE.get("messageId")), {})
        block, item = DETAIL_PAGE.get("block"), DETAIL_PAGE.get("item")
        blocks = turn.get("blocks") or []
        group = blocks[block] if type(block) is int and 0 <= block < len(blocks) else {}
        items = group.get("items", [])
        if not turn and codex_source:
            raise AbortIncremental()
        if "packed" in group:
            ref = group["overview"]["ref"]
            if ACTIVITY_PAGE and ACTIVITY_PAGE.get("ref") != ref:
                return {"activityPage": None}
            try:
                raw = zlib.decompress(base64.b64decode(group["packed"], validate=True))
                if hashlib.sha256(raw).hexdigest() != ref:
                    raise AbortIncremental()
                items = json.loads(raw.decode("utf8", "surrogatepass"))
            except (ValueError, TypeError, zlib.error) as exc:
                raise AbortIncremental() from exc
        if ACTIVITY_PAGE:
            offset = ACTIVITY_PAGE.get("offset")
            ref = ACTIVITY_PAGE.get("ref")
            if (
                type(offset) is not int
                or not 0 <= offset < len(items)
                or offset % ACTIVITY_PAGE_SIZE
                or (
                    "packed" not in group
                    and ref != hashlib.sha256(activity_bytes(items)).hexdigest()
                )
            ):
                return {"activityPage": None}
            return {
                "activityPage": {
                    "ref": ref,
                    "offset": offset,
                    "size": ACTIVITY_PAGE_SIZE,
                    "length": len(items),
                    "items": items[offset : offset + ACTIVITY_PAGE_SIZE],
                }
            }
        result = (
            items[item].get("result", {})
            if type(item) is int and 0 <= item < len(items)
            else {}
        )
        ref = result.get("ref")
        offset = OUTPUT_PAGE.get("offset")
        if (
            not ref
            or ref != OUTPUT_PAGE.get("ref")
            or type(offset) is not int
            or offset % OUTPUT_PAGE_SIZE
            or not 0 <= offset < result.get("length", 0)
        ):
            return {"outputPage": None}
        if codex_source and captured_output_page is None:
            read_codex_output(codex_source, turn.get("_offsets", {}).get(ref))
        return {"outputPage": captured_output_page}
    window = turns if SEARCH else turns[-MAX_TURNS:]
    if AGENT == "codex":
        window = visible_codex_turns(window)
    if SEARCH:
        return earlier_matches(window, SEARCH)
    messages = visible_messages(window)
    total = len(turns) if total_turns is None else total_turns
    page = {"messages": messages, "hasEarlier": total > MAX_TURNS}
    if page["hasEarlier"]:
        first = first_user or next(
            (row for row in turns if row["role"] == "user"), None
        )
        if first and all(row["id"] != first["id"] for row in messages):
            text = first["text"]
            if len(text) > 2200:
                text = text[:1650] + "\n…\n" + text[-547:]
            page["firstUser"] = {
                "role": "user",
                "id": first["id"],
                "text": text,
                "attachments": first.get("attachments", 0),
            }
    return page


def notice(cur, title, detail=None, failed=False):
    item = {"kind": "notice", "title": title}
    if failed or (isinstance(detail, str) and len(detail) > 1200):
        attach_result(item, detail, "failed" if failed else "returned")
    elif isinstance(detail, str) and detail:
        item["detail"] = detail
    cur["raw_blocks"].append(activity(item))


def completion_error(cur, error):
    detail = error.get("message") if isinstance(error, dict) else error
    if isinstance(detail, str) and detail.lstrip().startswith("{"):
        nested = _json_row(detail).get("error")
        if isinstance(nested, dict) and isinstance(nested.get("message"), str):
            detail = nested["message"] or detail
    blocks = cur["raw_blocks"]
    if blocks:
        last = blocks[-1].get("item", {})
        if (
            last.get("title") == "Provider error"
            and last.get("result", {}).get("text") == detail
        ):
            return
    notice(cur, "Provider error", detail, failed=True)


def shell_result(
    cur,
    output,
    status="returned",
    code=None,
    excluded=False,
    truncated=False,
    path=None,
):
    title = "Shell command"
    if status == "failed" and type(code) is int:
        title += f" · exit {code}"
    if excluded:
        title += " · excluded from context"
    if truncated:
        title += " · output truncated"
    item = {"kind": "notice", "title": title}
    if truncated and isinstance(path, str) and path:
        item["detail"] = "Pi saved the full output to " + path
    attach_result(item, output, status)
    cur["raw_blocks"].append(activity(item))
    return item


def finalize_assistant(turns, cur, total_turns=None):
    if not cur:
        return False
    blocks: list[dict] = []
    pending_acts = []
    # Keep prior updates in the work log; the latest snapshot gets its own card.
    latest_plan = next(
        (
            b.get("item")
            for b in reversed(cur["raw_blocks"])
            if "steps" in b.get("item", {})
            and b["item"].get("result", {}).get("status") != "failed"
        ),
        None,
    )
    for b in cur["raw_blocks"]:
        item = b.get("item", {})
        if item.get("questions"):
            result = item.get("result") or {}
            if not result or any(q.get("answers") for q in item["questions"]):
                pending_acts = []
                blocks.append(
                    {
                        "kind": "questions",
                        "questions": item["questions"],
                        "pending": not result,
                        "async": item.get("async", False),
                        **(
                            {"_request": item["_request"]}
                            if item.get("_request")
                            else {}
                        ),
                        **({"prompt": item["prompt"]} if item.get("prompt") else {}),
                    }
                )
                continue
        if b["kind"] == "activity" and b["item"] is not latest_plan:
            if not pending_acts:
                blocks.append({"kind": "activities", "items": pending_acts})
            pending_acts.append(b["item"])
            continue
        pending_acts = []
        if b["kind"] == "activity":
            blocks.append({"kind": "plan", "steps": b["item"]["steps"]})
        else:
            txt = (b.get("text") or "").strip()
            if txt:
                proposal = (
                    re.fullmatch(
                        r"<proposed_plan>\s*([\s\S]+?)\s*</proposed_plan>", txt
                    )
                    if AGENT == "codex"
                    else None
                )
                if proposal:
                    blocks.append({"kind": "proposal", "text": proposal[1]})
                elif blocks and blocks[-1]["kind"] == "markdown":
                    blocks[-1]["text"] += "\n\n" + txt
                else:
                    blocks.append(markdown(txt))
    if blocks:
        idx = len(turns) if total_turns is None else total_turns
        turns.append(
            {
                "id": cur.get("id") or f"a-{idx}",
                "role": "assistant",
                "model": cur.get("model"),
                "timestamp": cur.get("timestamp"),
                **({"_offsets": cur["_offsets"]} if "_offsets" in cur else {}),
                **({"durationMs": cur["durationMs"]} if "durationMs" in cur else {}),
                "blocks": blocks,
            }
        )
        return True
    return False


def ensure_assistant(cur, model=None, ts=None, native_id=None):
    if cur is None:
        cur = {"model": model, "timestamp": ts, "raw_blocks": []}
        if isinstance(native_id, str) and native_id:
            cur["id"] = "a-" + native_id
    else:
        if model:
            cur["model"] = model
        if ts:
            cur["timestamp"] = ts
    return cur


def claude_input(text):
    # Claude persists shell output and background notifications in user records.
    if text.startswith("<task-notification>") or re.fullmatch(
        r"(?:<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?</\1>\s*)+",
        text,
    ):
        return ""
    shell = re.fullmatch(r"<bash-input>([\s\S]*)</bash-input>", text)
    if shell:
        return "!" + shell[1]
    if re.fullmatch(
        r"(?:<command-(name|message|args)>[\s\S]*?</command-\1>\s*)+", text
    ):
        fields = dict(
            re.findall(r"<command-(name|message|args)>([\s\S]*?)</command-\1>", text)
        )
        name = fields.get("name") or "/" + fields.get("message", "").lstrip("/")
        args = fields.get("args", "").strip()
        if not args and name.lstrip("/") in (
            "login",
            "logout",
            "mcp",
            "clear",
            "help",
            "config",
            "status",
            "doctor",
            "model",
            "effort",
            "permissions",
            "theme",
            "exit",
            "quit",
            "compact",
        ):
            return ""
        return (name + " " + args).strip()
    return text


def no_session(error, **details):
    return {"ok": False, "noSession": True, "error": error, **details}


def session_info(sid, path):
    return {
        "sessionId": sid,
        "sessionPath": str(path),
        "sessionDir": dirname(path),
    }


def transcript(sid, path, rev, page, candidates=None, **fields):
    result = {
        "ok": True,
        "rev": rev,
        "agent": AGENT,
        **session_info(sid, path),
        **fields,
        **page,
    }
    if candidates is not None:
        result["unchanged"] = False
        if not page.get("delta"):
            result["candidates"] = candidates
    return result


def jsonl_history(sid, path, st, read, candidates=None):
    rev = history_revision(path, st)
    if PREV_REV == rev:
        return unchanged(rev, sid, path)
    previous, cpath = _load_ckpt(AGENT, path, st)
    for checkpoint in (previous, None) if previous else (None,):
        state = TurnState(checkpoint)
        saved = checkpoint or {}
        lines, offset, tail = _read_jsonl(path, saved.get("offset", 0), st.st_size)
        try:
            model, context, title, extra = read(
                map(_json_row, lines),
                state,
                saved,
                saved.get("model"),
                saved.get("context"),
            )
            meta = _checkpoint(offset, tail, model, context=context, **extra)
            page = _finish_page_and_ckpt(
                state, path, st, rev, sid, previous, cpath, meta
            )
        except AbortIncremental:
            if not checkpoint:
                raise
            continue
        return transcript(
            sid, path, rev, page, candidates, title=title, model=model, context=context
        )


def worktree_root(cwd):
    start = current = os.path.realpath(cwd)
    while True:
        git = join(current, ".git")
        if isfile(join(git, "HEAD")):
            return current
        if isfile(git):
            with open(git, "rb") as marker:
                if re.match(rb"gitdir: \S", marker.read(9)):
                    return current
        parent = dirname(current)
        if parent == current:
            return start
        current = parent


def unchanged(rev, sid, path, **extra):
    return {
        "ok": True,
        "unchanged": True,
        "rev": rev,
        **session_info(sid, path),
        **extra,
    }


def after_reset(session_id, updated_ms):
    return not RESET_AT or (
        session_id not in CLEARED_SESSIONS and updated_ms >= RESET_AT
    )


def paths_after_reset(paths, session_id):
    if not RESET_AT:
        return paths
    return [p for p in paths if after_reset(session_id(p), getmtime(p) * 1000)]


def rev_for_file(path):
    st = os.stat(path)
    return f"{st.st_mtime_ns}:{st.st_size}"


def history_revision(path, st=None):
    st = st or os.stat(path)
    return f"{path}:{st.st_ino}:{st.st_mtime_ns}:{st.st_size}:{MAX_TURNS}"


def profile_setting(key):
    # hc may spawn the reader from a different shell/profile than the target CLI.
    if PID:
        with suppress(OSError):
            with open(f"/proc/{PID}/environ", "rb") as f:
                data = f.read()
            for field in data.split(b"\0"):
                name, _, value = field.partition(b"=")
                if name == key.encode():
                    return os.fsdecode(value)
            return None
    return os.environ.get(key)


def profile_home():
    return (
        profile_setting("HOME")
        or profile_setting("USERPROFILE")
        or os.path.expanduser("~")
    )


def copilot_root_event(event, data):
    if (
        not isinstance(data, dict)
        or event.get("agentId")
        or data.get("parentToolCallId")
    ):
        return False
    if not data.get("parentAgentTaskId"):
        return True
    # Current Copilot assigns a parent task even to text submitted from the
    # main editor. Spawned task input lacks this user-submission envelope.
    return (
        event.get("type") == "user.message"
        and data.get("source") in (None, "user")
        and data.get("hasSubmittedTask") is True
        and data.get("interactionId")
        and data.get("messageId")
        and data.get("turnId") is not None
    )


def copilot_profile():
    if REQ.get("copilotRemote"):
        return None
    directory = (
        REQ.get("copilotConfigDir")
        or profile_setting("COPILOT_HOME")
        or join(profile_home(), ".copilot")
    )
    if not os.path.isabs(directory):
        if not REQ.get("copilotLaunchCwd"):
            return None
        directory = join(REQ["copilotLaunchCwd"], directory)
    return Path(directory)


def copilot_wrapped(text, lines):
    # Copilot can wrap both between words and in the middle of a word.
    rest = text.strip()
    for row in lines:
        part = row.strip()
        if not rest.startswith(part):
            return False
        rest = rest[len(part) :].lstrip()
    return not rest


def copilot_pending_shell(path, lines):
    completed = set()
    for raw in reversed(tail_text(str(path), 256 * 1024).splitlines()):
        event = _json_row(raw)
        kind = event.get("type")
        if kind not in ("permission.requested", "permission.completed"):
            continue
        data = event.get("data")
        if not copilot_root_event(event, data):
            continue
        key = data.get("requestId")
        if not isinstance(key, str) or not key:
            continue
        if kind == "permission.completed":
            completed.add(key)
            continue
        if key in completed or data.get("ownerSessionId") != path.parent.name:
            continue
        request = data.get("permissionRequest")
        if not isinstance(request, dict) or request.get("kind") != "shell":
            continue
        command = request.get("fullCommandText")
        if not isinstance(command, str) or not command.strip():
            continue
        if copilot_wrapped(command, lines):
            return True
    return False


def copilot_titled_path(profile, owned, candidates, turn):
    title = REQ.get("copilotTitle")
    prompt = (turn or {}).get("prompt")
    if len(owned) < 2 or not title or not prompt:
        return None

    db = profile / "session-store.db"
    titles = metadata_rows(
        db,
        "SELECT id, summary FROM sessions WHERE id IN ("
        + ",".join("?" for _ in owned)
        + ")",
        owned,
    )
    ids = [
        sid
        for sid, summary in titles
        if isinstance(summary, str) and summary.split() == title.split()
    ]
    if len(ids) != 1:
        return None
    path = next((p for p in candidates if p.parent.name == ids[0]), None)
    if not path:
        return None
    # A stale title during a sidebar switch must never identify a session on its own.
    lines = tail_text(str(path), 256 * 1024).splitlines()
    reply = None
    for is_user, text in reversed(list(copilot_text(lines, ids[0]))):
        if is_user:
            if turn.get("reply") and reply != turn["reply"]:
                return None
            return path if copilot_wrapped(text, prompt.splitlines()) else None
        if not reply:
            reply = text.strip()
    return None


def copilot_owner(profile):
    # Copilot CLI puts the PID in both the filename and contents of its
    # session lock. A freshly launched process can reuse a dead process's PID.
    root = profile / "session-state"
    if not root.is_dir():
        return None
    owned = []
    if PID:
        for lock in root.glob("*/inuse." + str(int(PID)) + ".lock"):
            try:
                if CREATED_MS and lock.stat().st_mtime * 1000 < int(CREATED_MS) - 5000:
                    continue
                with lock.open("rb") as f:
                    if f.read(32).strip() == str(PID).encode():
                        owned.append(lock.parent.name)
            except OSError:
                continue
    # On resume/switch the new lock can precede the new file. Wait for it
    # even if a sibling in the same repository already has a complete log.
    selected = owned[0] if len(owned) == 1 else None
    if not owned:
        selected = SEL_ID
    real_uuid = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
    if selected and not real_uuid.fullmatch(selected):
        return None
    cold = (
        LAUNCH_ID
        if not owned
        and not RESET_AT
        and REQ.get("lastResolvedSession") in (None, LAUNCH_ID)
        else None
    )
    turn = REQ.get("visibleTurn") if owned else None
    command = REQ.get("copilotCommand") if len(owned) > 1 else None
    if not selected and not cold and (not CWD or not (FPS or turn or command)):
        return None
    exact = selected or (cold if not FPS else None)
    ids = [exact] if exact else owned
    paths = (
        [root / sid / "events.jsonl" for sid in ids]
        if ids
        else root.glob("*/events.jsonl")
    )
    candidates, launch = [], None
    for path in paths:
        sid = path.parent.name
        if not real_uuid.fullmatch(sid):
            continue
        try:
            updated = path.stat().st_mtime * 1000
            if not after_reset(sid, updated):
                continue
            if (
                not selected
                and cold != sid
                and CREATED_MS
                and not IS_RESUMED
                and updated < int(CREATED_MS) - 5000
            ):
                continue
            with path.open("rb") as f:
                header = json.loads(f.readline(256 * 1024))
            data = header.get("data") or {}
            if header.get("type") != "session.start" or data.get("sessionId") != sid:
                continue
            if selected == sid:
                return path
            if cold == sid:
                launch = path
            cwd = (data.get("context") or {}).get("cwd")
            if (
                CWD
                and isinstance(cwd, str)
                and normcase(normpath(cwd)) == normcase(CWD)
            ):
                candidates.append(path)
        except (OSError, ValueError, AttributeError):
            continue
    if command:
        pending = [path for path in candidates if copilot_pending_shell(path, command)]
        if pending:
            return (
                pending[0]
                if len(pending) == 1
                else visible_session(pending, copilot_text, turn)
            )
    if selected or not (FPS or turn):
        return launch
    return visible_session(candidates, copilot_text, turn) or copilot_titled_path(
        profile, owned, candidates, turn
    )


def copilot_text(lines, _sid):
    for event in map(_json_row, lines):
        data = event.get("data")
        if (
            copilot_root_event(event, data)
            and (
                event.get("type") == "assistant.message"
                or event.get("type") == "user.message"
                and data.get("source") in (None, "user")
            )
            and isinstance(data.get("content"), str)
        ):
            yield event["type"] == "user.message", data["content"]


def visible_session(candidates, read_text, turn):
    # Sidebar sessions can share both the PID and cwd. Only compare root
    # conversation text, excluding tool results, subagents and metadata.
    hits, pairs = [], []
    prompt = (turn or {}).get("prompt")
    reply = (turn or {}).get("reply")
    if not FPS and not (prompt and reply):
        return None
    size = min(256 * 1024, (16 * 1024 * 1024) // max(1, len(candidates)))
    for path in candidates:
        messages = list(
            read_text(tail_text(str(path), size).splitlines(), path.parent.name)
        )
        matched = {
            fp
            for fp in FPS
            if len(fp.strip()) >= 12 and any(fp in text for _, text in messages)
        }
        if prompt and (matched or reply):
            answered = None
            for is_user, text in reversed(messages):
                if is_user:
                    if answered and text.strip() == prompt:
                        pairs.append(path)
                    break
                if text.strip() and answered is None:
                    answered = (
                        text.strip() == reply
                        if reply
                        else any(fp in text for fp in matched)
                    )
        if matched:
            hits.append((path, matched))
    if pairs:
        return pairs[0] if len(pairs) == 1 else None
    best = sorted(hits, key=lambda item: len(item[1]), reverse=True)
    if best and (len(best) == 1 or len(best[0][1]) > len(best[1][1])):
        unique = best[0][1].difference(*(row[1] for row in best[1:]))
        if len(unique) >= 2 or any(len(fp) >= 32 for fp in unique):
            return best[0][0]
    return None


def copilot_paste(text, session):
    # Copilot replaces a large paste in user.message with a session-local file tag.
    if not text.startswith("<pasted_content "):
        return text
    tag = re.fullmatch(
        r'<pasted_content file="([^"\r\n]+[/\\](paste-[0-9]{13}\.txt))" '
        r'size="([0-9]{1,6}(?:\.[0-9]{1,2})?) (KB|MB)" lines="([0-9]{1,8})" />',
        text,
    )
    if not tag:
        return text
    folder = session / "files"
    path = folder / tag[2]
    if str(path) != tag[1]:
        return text
    with suppress(OSError, ValueError, RuntimeError):
        if session.is_symlink() or folder.resolve() != session.resolve() / "files":
            return text
        with _owned_reader(path, private=False) as stream:
            st = os.fstat(stream.fileno())
            unit = 1024 if tag[4] == "KB" else 1024 * 1024
            scale = 10 ** len(tag[3].partition(".")[2])
            reported = int(tag[3].replace(".", "")) * unit
            if (
                st.st_nlink != 1
                or st.st_size > 8 * 1024 * 1024
                or 2 * abs(st.st_size * scale - reported) > unit
            ):
                return text
            raw = stream.read(st.st_size + 1)
        if len(raw) == st.st_size and raw.count(b"\n") + 1 == int(tag[5]):
            return raw.decode("utf-8")
    return text


def _copilot_step(event, state, model, context, title, session):
    data = event.get("data")
    if not copilot_root_event(event, data):
        return model, context, title
    kind, ts, eid = event.get("type"), event.get("timestamp"), event.get("id")
    if kind in ("session.start", "session.resume", "session.model_change"):
        model = data.get("selectedModel") or data.get("newModel") or model
        context = None
    elif kind == "session.title_changed":
        title = data.get("title") or title
    elif kind == "session.usage_info":
        tokens, limit = data.get("currentTokens"), data.get("tokenLimit")
        if isinstance(tokens, int) and isinstance(limit, int) and limit > 0:
            context = f"{tokens:,} / {limit:,} tokens"
    elif kind == "user.message":
        if data.get("source") not in (None, "user"):
            return model, context, title
        text = data.get("content")
        files = data.get("attachments")
        count = len(files) if isinstance(files, list) else 0
        if not isinstance(text, str) or not (text.strip() or count):
            return model, context, title
        if data.get("hasSubmittedTask") is True:
            text = copilot_paste(text, session)
        row = state.add_user(text, attachments=count, timestamp=ts, explicit_id=eid)
        if data.get("delivery") == "queued":
            row["queued"] = True
    elif kind in (
        "assistant.message",
        "tool.execution_start",
        "tool.execution_complete",
        "tool.user_requested",
        "session.error",
        "abort",
        "session.compaction_complete",
        "session.task_complete",
    ):
        if kind == "tool.user_requested" and data.get("toolName") == "local_shell":
            cid, args = data.get("toolCallId"), data.get("arguments")
            command = as_dict(args).get("command")
            if (
                isinstance(cid, str)
                and cid
                and not state.has_pending(cid)
                and isinstance(command, str)
                and command.strip()
            ):
                state.add_user("!" + command, timestamp=ts, explicit_id=eid)
                cur = state.ensure_cur(model, ts, "shell-" + cid)
                state.pending[cid] = shell_result(cur, "", "running")
                return model, context, title
        if kind == "assistant.message" and data.get("model"):
            if model != data["model"]:
                context = None
            model = data["model"]
        cur = state.ensure_cur(model, ts)
        if eid and not cur.get("id"):
            cur["id"] = eid
        if kind == "assistant.message":
            thinking, text = data.get("reasoningText"), data.get("content")
            if isinstance(thinking, str) and thinking.strip():
                cur["raw_blocks"].append(thought(thinking))
            if isinstance(text, str) and text.strip():
                cur["raw_blocks"].append(markdown(text))
        if kind in ("assistant.message", "tool.execution_start", "tool.user_requested"):
            calls = data.get("toolRequests") if kind == "assistant.message" else [data]
            for call in object_rows(calls):
                cid = call.get("toolCallId")
                if not isinstance(cid, str) or not cid or state.has_pending(cid):
                    continue
                name = call.get("name") or call.get("toolName") or "tool"
                args = call.get("arguments")
                if name == "edit" and isinstance(args, dict) and "old_str" in args:
                    args = {
                        **args,
                        "old_string": args["old_str"],
                        "new_string": args.get("new_str"),
                    }
                item = record_call(cur, state.pending, cid, name, args)
                if name == "view":
                    item["category"] = "read"
                elif name == "powershell":
                    item["category"] = "command"
        elif kind == "tool.execution_complete":
            result = as_dict(data.get("result"))
            error = as_dict(data.get("error"))
            output = (
                result.get("content") or result.get("contents") or error.get("message")
            )
            status = "returned"
            if data.get("success") is False:
                denied = error.get("code") == "rejected"
                status = "rejected" if denied else "failed"
            item = state.get_pending(data.get("toolCallId"))
            if item and item.get("kind") == "notice" and data.get("isUserRequested"):
                code = as_dict(data.get("shellExecution")).get("exitCode")
                if status == "failed" and type(code) is int:
                    item["title"] = f"Shell command · exit {code}"
                if status == "returned" and data.get("success") is True:
                    status = "completed"
            attach_result(item, output, status, copilot_answers(item, result))
        elif kind == "session.error":
            notice(cur, "Provider error", data.get("message"), failed=True)
        elif kind == "abort":
            notice(cur, "Turn interrupted", data.get("reason"))
        elif kind == "session.compaction_complete":
            ok = data.get("success") is not False
            notice(
                cur,
                "Context compacted" if ok else "Compaction failed",
                data.get("summaryContent"),
                failed=not ok,
            )
        elif kind == "session.task_complete" and isinstance(data.get("summary"), str):
            notice(
                cur,
                "Task complete" if data.get("success") is not False else "Task failed",
                data["summary"],
                failed=data.get("success") is False,
            )
    return model, context, title


def run_copilot():
    profile = copilot_profile()
    result = copilot_session(copilot_owner(profile) if profile else None)
    if profile:
        settings = local_json(profile / "settings.json")
        status = settings.get("statusLine")
        footer = settings.get("footer")
        result["copilotStatusLine"] = (
            isinstance(status, dict)
            and status.get("type", "command") == "command"
            and isinstance(status.get("command"), str)
            and bool(status["command"].strip())
            and not (isinstance(footer, dict) and footer.get("showCustom") is False)
        )
    return result


def copilot_session(path):
    if not path:
        return no_session("no active Copilot session")

    def read(events, state, saved, model, context):
        title = saved.get("title")
        for event in events:
            model, context, title = _copilot_step(
                event, state, model, context, title, path.parent
            )
        return model, context, title or state.title(), {"title": title}

    return jsonl_history(path.parent.name, path, os.stat(path), read)


def iso_millis(value):
    import datetime

    # Python 3.9 and 3.10 require exactly three or six fractional digits.
    value = re.sub(
        r"\.(\d{1,9})(?=Z?$|[+-]\d\d:\d\d$)",
        lambda m: "." + m.group(1)[:6].ljust(6, "0"),
        value,
    )
    return (
        datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000
    )


def grok_child(pid):
    proc = Path("/proc") / str(pid)
    (child,) = (proc / "task" / proc.name / "children").read_text().split()
    return int(child), basename(os.readlink(proc.with_name(child) / "exe"))


def grok_owner(root):
    # The npm launcher starts Grok directly or through bubblewrap on Linux.
    pids = {int(PID)} if PID else set()
    if PID:
        proc = Path("/proc") / str(PID)
        with suppress(OSError, ValueError):
            if basename(os.readlink(proc / "exe")) in ("node", "bun"):
                child, exe = grok_child(PID)
                if exe == "bwrap":
                    child, exe = grok_child(child)
                if re.fullmatch(r"grok(?:-\d+(?:\.\d+)+(?:-[\w.-]+)?)?", exe):
                    pids.add(child)
    owned = set()
    try:
        registry = json.loads((root / "active_sessions.json").read_bytes())
    except (OSError, ValueError):
        registry = []
    for row in object_rows(registry):
        if row.get("pid") not in pids or not isinstance(row.get("session_id"), str):
            continue
        try:
            ticks = process_start_ticks(row["pid"])
        except (OSError, ValueError, IndexError):
            ticks = None
        if ticks is not None and isinstance(row.get("pid_start"), int):
            if row["pid_start"] != ticks:
                continue
        else:
            try:
                opened = iso_millis(row["opened_at"])
                if not CREATED_MS or opened < int(CREATED_MS) - 5000:
                    continue
            except (KeyError, ValueError, TypeError, AttributeError):
                continue
        owned.add(row["session_id"])
    base = (root / "sessions").resolve()
    for pid in pids:
        for fd in (Path("/proc") / str(pid) / "fd").glob("*"):
            try:
                path = Path(os.readlink(fd))
                if (
                    path.name in ("events.jsonl", "updates.jsonl")
                    and path.parents[2] == base
                ):
                    owned.add(path.parent.name)
            except (OSError, IndexError):
                continue
    if len(owned) > 1:
        if HINT:
            return grok_log(base, HINT) if HINT in owned else None
        turn = REQ.get("visibleTurn")
        if not (FPS or turn):
            return None
        candidates = dict(log for sid in owned if (log := grok_log(base, sid)))
        path = visible_session(candidates, grok_text, turn)
        return (path, candidates[path]) if path else None
    sid = next(iter(owned), None)
    if not sid and not RESET_AT and REQ.get("lastResolvedSession") in (None, LAUNCH_ID):
        sid = LAUNCH_ID
    if HINT and sid != HINT:
        return None
    return grok_log(base, sid)


def grok_log(base, sid):
    if not isinstance(sid, str) or not re.fullmatch(
        r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", sid, re.I
    ):
        return None
    # Long worktree paths use Grok's slug+hash directory. An exact UUID and
    # matching summary work for both layouts and for a resumed different cwd.
    dirs = list(base.glob("*/" + sid))
    if len(dirs) != 1:
        return None
    folder = dirs[0]
    try:
        summary = json.loads((folder / "summary.json").read_bytes())
        if (summary.get("info") or {}).get("id") != sid or summary.get("hidden"):
            return None
        path = folder / "updates.jsonl"
        if not after_reset(sid, path.stat().st_mtime * 1000):
            return None
        return path, summary
    except (OSError, ValueError, AttributeError):
        return None


def _grok_event(line, sid):
    envelope = _json_row(line)
    params = envelope.get("params", envelope)
    # Native fork replay rewrites copied notifications to the new ID.
    if not isinstance(params, dict) or params.get("sessionId") != sid:
        return None
    event = params.get("update")
    if not isinstance(event, dict):
        return None
    return envelope.get("method", "session/update"), event, envelope.get("timestamp")


def grok_text(lines, sid):
    messages = []
    previous = None
    for line in lines:
        row = _grok_event(line, sid)
        if not row:
            continue
        method, event, _ = row
        kind = event.get("sessionUpdate")
        if kind == "rewind_marker":
            messages.clear()
        meta = event.get("_meta")
        key = (kind, as_dict(meta).get("promptIndex"))
        if (
            method == "session/update"
            and kind in ("user_message_chunk", "agent_message_chunk")
            and not (isinstance(meta, dict) and meta.get("hostTurn"))
        ):
            content = event.get("content")
            if isinstance(content, dict) and isinstance(content.get("text"), str):
                if previous != key or not messages:
                    messages.append((kind == "user_message_chunk", []))
                messages[-1][1].append(content["text"])
                previous = key
                continue
        previous = None
    for user, chunks in messages:
        yield user, "".join(chunks)


def grok_rows(stream, sid, ckpt, progress):
    # A rewind discards its zero-based opening prompt and all later updates.
    # Cold replay keeps only offsets until all rewinds are known.
    offsets, starts = [], []
    saved = ckpt or {}
    in_user = saved.get("grokInUser", False)
    marked = saved.get("grokMarked", False)
    previous_index = saved.get("grokPrevIndex")
    stream.seek(saved.get("offset", 0))
    while True:
        offset = stream.tell()
        line = stream.readline()
        if not line:
            break
        row = _grok_event(line, sid)
        if not row:
            continue
        method, event, _ = row
        kind = event.get("sessionUpdate")
        if method == "_x.ai/session/update" and kind == "rewind_marker":
            if ckpt:
                raise AbortIncremental()
            target = event.get("target_prompt_index")
            if isinstance(target, int) and 0 <= target < len(starts):
                del offsets[starts[target] :]
                del starts[target:]
            in_user = False
            continue
        new_user = False
        if kind == "user_message_chunk":
            meta = as_dict(event.get("_meta"))
            if method != "session/update" or meta.get("hostTurn"):
                in_user = False
                continue
            # Older builds have unmarked runs of user chunks.
            index = meta.get("promptIndex")
            new_user = not in_user or index != previous_index
            in_user, previous_index = True, index
            if index is None and marked:
                continue
            marked |= index is not None
        else:
            in_user = False
        if ckpt:
            yield offset, new_user, *row
        else:
            if new_user:
                starts.append(len(offsets))
            offsets.append((offset, new_user))
    progress.update(
        offset=offset,
        grokInUser=in_user,
        grokMarked=marked,
        grokPrevIndex=previous_index,
    )
    for offset, new_user in offsets:
        stream.seek(offset)
        row = _grok_event(stream.readline(), sid)
        if row:
            yield offset, new_user, *row


def _grok_step(offset, new_user, method, event, ts, state, model, user):
    kind = event.get("sessionUpdate")
    content = event.get("content") or {}
    meta = event.get("_meta") or {}
    if method == "_x.ai/session/update":
        reason = event.get("stop_reason")
        if kind == "turn_completed" and reason == "error":
            completion_error(
                state.ensure_cur(model, ts),
                event.get("agent_result") or event.get("error"),
            )
        elif kind == "turn_completed" and reason in (
            "cancelled",
            "rate_limit",
            "max_tokens",
            "refusal",
        ):
            cur = state.ensure_cur(model, ts)
            notice(
                cur,
                "Turn interrupted" if reason == "cancelled" else "Turn stopped",
                reason.replace("_", " "),
            )
        return user
    if method != "session/update":
        return user
    if kind == "user_message_chunk" and isinstance(content, dict):
        cm = content.get("_meta") or {}
        if not isinstance(cm, dict) or cm.get("bashCommand") is not None:
            return user
        if new_user:
            state.finalize_cur()
            user = None
        text = cm.get("displayText") or (
            content.get("text") if content.get("type") == "text" else ""
        )
        if isinstance(text, str):
            text = re.sub(r"<(fork-context|resume-context)>[\s\S]*?</\1>\s*", "", text)
        else:
            text = ""
        attachment = content.get("type") in (
            "image",
            "audio",
            "resource",
            "resource_link",
        )
        if not text and not attachment:
            return user
        if user is None:
            user = state.add_user(
                "", explicit_id=f"u-{offset}", attachments=0, timestamp=ts
            )
        user["text"] += text
        user["attachments"] += int(attachment)
        return user
    if kind not in (
        "agent_message_chunk",
        "agent_thought_chunk",
        "tool_call",
        "tool_call_update",
        "plan",
    ):
        return user
    user = None
    cur = state.ensure_cur(model, ts)
    cur.setdefault("id", f"a-{offset}")
    blocks = cur["raw_blocks"]
    if kind in ("agent_message_chunk", "agent_thought_chunk"):
        text = (
            content.get("text")
            if isinstance(content, dict) and content.get("type") == "text"
            else None
        )
        if not isinstance(text, str) or not text:
            return user
        if kind == "agent_message_chunk":
            if blocks and blocks[-1]["kind"] == "markdown":
                blocks[-1]["text"] += text
            else:
                blocks.append(markdown(text))
        elif blocks and blocks[-1].get("item", {}).get("kind") == "thinking":
            item = blocks[-1]["item"]
            item["detail"] = (item["detail"] + text)[:1200]
        else:
            blocks.append(thought(text))
    elif kind == "plan":
        entries = event.get("entries") or []
        steps = [
            {"step": e.get("content"), "status": e.get("status")}
            for e in entries
            if isinstance(e, dict)
        ]
        blocks.append(activity(tool_activity("update_plan", {"plan": steps})))
    else:
        cid = event.get("toolCallId")
        if not isinstance(cid, str) or not cid:
            return user
        tool = as_dict(meta).get("x.ai/tool")
        name = as_dict(tool).get("name")
        item = state.get_pending(cid)
        raw = as_dict(event.get("rawInput"))
        args = {
            k: raw[k]
            for k in (
                "command",
                "description",
                "path",
                "file_path",
                "target_file",
                "pattern",
                "query",
            )
            if isinstance(raw.get(k), str)
        }
        if item is None:
            item = record_call(
                cur,
                state.pending,
                cid,
                name or event.get("title") or "Tool",
                args or None,
            )
        elif args:
            item["detail"] = tool_detail(args)
        if (
            name == "ask_user_question"
            or raw.get("variant") == "AskUserQuestion"
            or event.get("title") == "ask_user_question"
        ):
            questions = question_rows("ask_user_question", raw)
            if questions:
                item["questions"] = questions
        if isinstance(event.get("title"), str) and event["title"].strip():
            item["title"] = short(event["title"], 160)
        if event.get("kind") in ("read", "edit", "search", "execute"):
            item["category"] = (
                "command" if event["kind"] == "execute" else event["kind"]
            )
        pieces = []
        for part in object_rows(content):
            if part.get("type") == "diff":
                patch = edit_preview(
                    "edit",
                    {
                        "path": part.get("path"),
                        "oldText": part.get("oldText") or "",
                        "newText": part.get("newText") or "",
                    },
                )
                if patch:
                    item["patch"] = patch
            if part.get("type") == "content" and isinstance(part.get("content"), dict):
                pieces.append(part["content"])
        status = event.get("status")
        if (
            status == "failed"
            and isinstance(meta, dict)
            and meta.get("toolNotRun") == "rejected"
        ):
            status = "rejected"
        response = as_dict(as_dict(event.get("rawOutput")).get("UserAnswered"))
        answers = [
            [*as_list(row.get("picked")), as_text(row.get("typed"))]
            for row in object_rows(response.get("answers"))
        ]
        if pieces or answers:
            attach_result(item, pieces, status or "in_progress", answers)
        elif status in ("completed", "failed", "rejected"):
            item.setdefault("result", {"text": ""})["status"] = status
    return user


def run_grok():
    directory = profile_setting("GROK_HOME") or join(profile_home(), ".grok")
    owner = grok_owner(Path(directory)) if os.path.isabs(directory) else None
    if not owner:
        return no_session("no confirmed Grok session")
    path, summary = owner
    sid = path.parent.name
    st = os.stat(path)
    rev = (
        history_revision(path, st) + ":" + rev_for_file(path.with_name("summary.json"))
    )
    if PREV_REV == rev:
        return unchanged(rev, sid, path)
    model = summary.get("current_model_id")
    prev_ckpt, cpath = _load_ckpt("grok", path, st)
    if prev_ckpt and prev_ckpt.get("model") != model:
        prev_ckpt = None
    for use_ckpt in (prev_ckpt, None) if prev_ckpt else (None,):
        try:
            state = TurnState(use_ckpt)
            user = None
            if use_ckpt and use_ckpt.get("inUser") and state.turns:
                last = state.turns[-1]
                if last.get("role") == "user":
                    user = last
                    if state.first_user and state.first_user.get("id") == user.get(
                        "id"
                    ):
                        state.first_user = user
            progress = {}
            with open(path, "rb") as stream:
                for row in grok_rows(stream, sid, use_ckpt, progress):
                    user = _grok_step(*row, state, model, user)
            offset = progress.pop("offset")
            tail = _tail_hex(path, offset)
            ckpt_meta = _checkpoint(
                offset if tail else 0, tail, model, inUser=user is not None, **progress
            )
            page = _finish_page_and_ckpt(
                state, path, st, rev, sid, prev_ckpt, cpath, ckpt_meta
            )
            title = (
                summary.get("generated_title")
                or summary.get("session_summary")
                or state.title()
            )
            return transcript(sid, path, rev, page, title=title, model=model)
        except AbortIncremental:
            continue


def opencode_activity(block):
    state = as_dict(block.get("state"))
    name = block.get("tool") or block.get("name") or "tool"
    item = tool_activity(name, state.get("input"))
    if name in ("edit", "write"):
        item["category"] = "edit"
    if state.get("status") in ("completed", "error"):
        failed = state["status"] == "error"
        status = "failed" if failed else "completed"
        output = (
            state.get("error") if failed else state.get("content", state.get("output"))
        )
        if isinstance(output, dict):
            if failed and output.get("type") == "aborted":
                status = (
                    "rejected"
                    if output.get("message") == "The user declined this tool call"
                    else "interrupted"
                )
            output = output.get("message")
        attach_result(
            item, output, status, as_dict(state.get("metadata")).get("answers")
        )
    return activity(item)


def antigravity_answers(event, count):
    if event.get("source") != "MODEL" or event.get("status") != "DONE" or not count:
        return None
    lines = as_text(event.get("content")).splitlines()
    header = ("Created At: ", "Completed At: ", "Duration: ")
    if len(lines) < len(header) + count or not all(
        lines[index].startswith(prefix) for index, prefix in enumerate(header)
    ):
        return None
    answers = []
    for line in lines[len(header) :]:
        if line.startswith(f"A{len(answers) + 1}: "):
            answers.append(line.partition(": ")[2])
        elif not answers or re.match(r"^A\d+: ", line):
            return None
        else:
            answers[-1] += "\n" + line
    return answers if len(answers) == count else None


def _agy_step(o, state, model, context):
    t = o.get("type")
    if t == "USER_INPUT" and o.get("source") == "USER_EXPLICIT":
        state.agy_calls.clear()
        state.finalize_cur()
        raw = o.get("content") or ""
        m = re.search(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", raw)
        txt = (
            m.group(1).strip()
            if m
            else re.sub(
                r"<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>",
                "",
                raw,
            ).strip()
        )
        media = o.get("media") or []
        if txt or media:
            state.add_user(
                txt or "[image]", attachments=len(media), timestamp=o.get("created_at")
            )
    elif t == "PLANNER_RESPONSE":
        model = o.get("model") or model
        inp = (o.get("input_tokens") or 0) + (o.get("cache_read_tokens") or 0)
        outp = o.get("output_tokens") or 0
        if inp or outp:
            context = f"{inp // 1000}K in · {outp} out"
        cur = state.ensure_cur(model, o.get("created_at"))
        th = (o.get("thinking") or "").strip()
        if th:
            cur["raw_blocks"].append(thought(th))
        state.agy_calls.clear()
        for tc in object_rows(o.get("tool_calls")):
            name = tc.get("name") or "tool"
            item = tool_activity(name, tc.get("args"))
            cur["raw_blocks"].append(activity(item))
            state.agy_calls.setdefault(str(name).upper(), []).append(item)
        cnt = (o.get("content") or "").strip()
        if cnt:
            cur["raw_blocks"].append(markdown(cnt))
    elif (
        t == "GENERIC"
        and set(state.agy_calls) == {"ASK_QUESTION"}
        and len(state.agy_calls["ASK_QUESTION"]) == 1
    ):
        item = state.agy_calls["ASK_QUESTION"][0]
        answers = antigravity_answers(o, len(item.get("questions") or []))
        if answers:
            state.agy_calls.clear()
            attach_result(item, "", "completed", answers)
    elif t in state.agy_calls and len(state.agy_calls[t]) == 1:
        # A transcript step has a type but may omit its call ID.
        # Repeated same-name calls in a parallel batch are ambiguous.
        state_str = str(o.get("status") or "").upper()
        if state_str in ("DONE", "ERROR", "FAILED"):
            attach_result(
                state.agy_calls.pop(t)[0],
                o.get("content"),
                "completed" if state_str == "DONE" else "failed",
            )
    elif t == "ERROR_MESSAGE":
        cur = state.ensure_cur(model, o.get("created_at"))
        notice(cur, "Provider error", o.get("content"), failed=True)
    return model, context


def _agy_prefer_full(p):
    if basename(p) == "transcript.jsonl":
        full = join(dirname(p), "transcript_full.jsonl")
        with suppress(OSError):
            if isfile(full) and (os.path.getsize(full) > 0 or os.path.getsize(p) == 0):
                return full
    return p


def run_antigravity():
    base = join(profile_home(), ".gemini", "antigravity-cli", "brain")
    target_uuid = SEL_ID
    if not target_uuid and PID:
        fd_dir = f"/proc/{PID}/fd"
        if os.path.isdir(fd_dir):
            for name in os.listdir(fd_dir):
                try:
                    lnk = os.readlink(join(fd_dir, name))
                except Exception:
                    continue
                m = re.search(
                    r"/(?:presence|conversations)/([0-9a-f-]{36})\.(?:lock|db)", lnk
                )
                if m:
                    target_uuid = m.group(1)
                    break
    path = None
    cands = None
    if target_uuid and not RESET_AT and PREV_PATH and isfile(PREV_PATH):
        parts = PREV_PATH.split(os.sep)
        if len(parts) >= 4 and parts[-4] == target_uuid:
            path = _agy_prefer_full(PREV_PATH)
    if not path:
        import glob

        by_uid = {}
        for p in glob.glob(join(base, "*/.system_generated/logs/transcript.jsonl")):
            by_uid[p.split(os.sep)[-4]] = _agy_prefer_full(p)
        for p in glob.glob(
            join(base, "*/.system_generated/logs/transcript_full.jsonl")
        ):
            by_uid.setdefault(p.split(os.sep)[-4], p)
        all_paths = paths_after_reset(
            list(by_uid.values()),
            lambda p: p.split(os.sep)[-4],
        )
        all_paths.sort(key=getmtime, reverse=True)
        cands = []
        for p in all_paths[:8]:
            uid = p.split(os.sep)[-4]
            cands.append({"id": uid, "title": uid[:8], "updated": int(getmtime(p))})
        if target_uuid:
            path = next(
                (p for p in all_paths if p.split(os.sep)[-4] == target_uuid), None
            )
        elif HINT:
            matches = [
                p for p in all_paths if p.split(os.sep)[-4].lower().startswith(HINT)
            ]
            path = (
                matches[0]
                if len(matches) == 1
                else pick_by_fingerprint(matches, require_match=True)
            )
        else:
            path = launch_match(
                all_paths,
                lambda p: p.split(os.sep)[-4].lower(),
                require_match=bool(PID or CWD),
            )
    if not path or not os.path.exists(path):
        return no_session("no antigravity transcript")
    st = os.stat(path)
    if not target_uuid and is_fresh_stale(st.st_mtime, path):
        return no_session("stale antigravity transcript")

    sid = path.split(os.sep)[-4]
    if cands is None:
        cands = [{"id": sid, "title": sid[:8], "updated": int(st.st_mtime)}]

    def read(events, state, saved, model, context):
        for event in events:
            model, context = _agy_step(event, state, model, context)
        return model, context, state.title(sid[:8]), {}

    return jsonl_history(sid, path, st, read, cands)


def append_prose(cur, block, *, api_error=False):
    kind = block.get("type")
    if kind not in ("thinking", "reasoning", "text", "output_text"):
        return
    value = block.get("thinking" if kind == "thinking" else "text")
    if not isinstance(value, str) or not (text := value.strip()):
        return
    if kind in ("thinking", "reasoning"):
        cur["raw_blocks"].append(thought(text))
    elif api_error:
        notice(cur, "Provider error", text, failed=True)
    else:
        cur["raw_blocks"].append(markdown(text))


def claude_user(o, state, model, seen_prompts):
    t, entry_id = o.get("type"), o.get("uuid")
    prompt_id = entry_id
    if t == "attachment":
        # A prompt delivered during a tool turn may exist only as
        # this attachment. Queue-operation rows also cover inputs
        # that the user took back before delivery.
        queued = o.get("attachment")
        if (
            not isinstance(queued, dict)
            or queued.get("type") != "queued_command"
            or queued.get("commandMode") != "prompt"
        ):
            return
        author = as_dict(queued.get("origin")).get("kind")
        if (
            (
                author != "human"
                and not (author is None and queued.get("typedByPerson") is True)
            )
            or queued.get("isMeta")
            or queued.get("promptRewritten")
        ):
            return
        c = queued.get("prompt")
        prompt_id = queued.get("source_uuid") or entry_id
    else:
        c = as_dict(o.get("message")).get("content")
    txt = as_text(c)
    attachments = 0
    if isinstance(c, list):
        parts = []
        for block in object_rows(c):
            kind = block.get("type")
            if kind in ("image", "document"):
                attachments += 1
            elif kind == "text" and isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif t == "user" and kind == "tool_result":
                status = {
                    "interrupted": "interrupted",
                    "user-rejected": "rejected",
                }.get(o.get("toolDenialKind"))
                attach_result(
                    state.get_pending(block.get("tool_use_id"), remove=True),
                    block.get("content"),
                    status or ("failed" if block.get("is_error") else "returned"),
                    as_dict(o.get("toolUseResult")).get("answers"),
                )
        txt = "\n".join(parts)
    literal = t == "attachment" or (
        o.get("turnOrigin") == "human" and not o.get("rowSource")
    )
    if literal and "pasted_content" in txt:
        # Claude wraps a paste after escaping any delimiters typed by the user.
        txt = re.sub(
            r'\n\n<pasted_content id="([0-9a-f]{4})">\n(.*?)\n</pasted_content id="\1">\n',
            r"\2",
            txt,
            flags=re.S,
        )
        txt = re.sub(r"<\\(?=/?pasted_content\b)", "<", txt)
    txt = txt.strip()
    if not literal and not txt.startswith("<bash-"):
        txt = re.sub(r"<system-reminder>[\s\S]*?</system-reminder>", "", txt).strip()
    if (
        not literal
        and not attachments
        and txt
        in (
            "[Request interrupted by user]",
            "[Request interrupted by user for tool use]",
        )
    ):
        cur = state.ensure_cur(model, o.get("timestamp"), entry_id)
        notice(cur, "Turn interrupted")
        return
    if not literal:
        output = re.fullmatch(
            r"<bash-stdout>(.*)</bash-stdout>\s*<bash-stderr>(.*)</bash-stderr>",
            txt,
            re.S,
        )
        if output:
            parent = o.get("parentUuid")
            prev = state.turns[-1] if state.turns else {}
            if (
                prev.get("role") == "user"
                and prev.get("text", "").startswith("!")
                and (not parent or prev.get("id") == f"u-{parent}")
            ):
                shell_result(
                    state.ensure_cur(model, o.get("timestamp"), entry_id),
                    "\n".join(s for s in output.groups() if s),
                )
            return
        txt = claude_input(txt)
    if not txt and not attachments:
        return
    row_id = None
    if isinstance(prompt_id, str) and prompt_id:
        if prompt_id in seen_prompts:
            return
        seen_prompts.add(prompt_id)
        row_id = "u-" + prompt_id
    state.add_user(
        txt,
        attachments=attachments,
        timestamp=o.get("timestamp"),
        explicit_id=row_id,
    )


def _claude_step(
    o, state, model, title, custom_title, context, seen_entries, seen_prompts
):
    t = o.get("type")
    entry_id = o.get("uuid")
    if t in ("user", "assistant", "attachment") and (
        o.get("isSidechain") or o.get("isMeta") or o.get("isCompactSummary")
    ):
        return model, title, custom_title, context
    if (
        t in ("user", "assistant", "attachment", "system")
        and isinstance(entry_id, str)
        and entry_id
    ):
        if entry_id in seen_entries:
            return model, title, custom_title, context
        seen_entries.add(entry_id)
    if t == "ai-title" and o.get("aiTitle"):
        title = o["aiTitle"]
    elif t == "custom-title" and isinstance(o.get("customTitle"), str):
        custom_title = o["customTitle"].strip() or None
    elif t == "cost-state" and o.get("totalCostUSD") is not None:
        context = "$" + f"{float(o['totalCostUSD']):.3f}"
    elif t == "system" and o.get("subtype") == "compact_boundary":
        cur = state.ensure_cur(model, o.get("timestamp"), entry_id)
        notice(cur, "Context compacted")
    elif t == "system" and o.get("subtype") == "turn_duration":
        duration = o.get("durationMs")
        if (
            state.cur
            and not o.get("isSidechain")
            and type(duration) is int
            and duration >= 0
        ):
            state.cur["durationMs"] = duration
    elif t in ("user", "attachment"):
        claude_user(o, state, model, seen_prompts)
    elif t == "assistant":
        msg = as_dict(o.get("message"))
        if msg.get("model") and msg["model"] != "<synthetic>":
            model = msg["model"]
        cur = state.ensure_cur(model, o.get("timestamp"), entry_id)
        for block in object_rows(msg.get("content")):
            if block.get("type") == "tool_use":
                record_call(
                    cur,
                    state.pending,
                    block.get("id"),
                    block.get("name", "tool"),
                    block.get("input"),
                )
            else:
                append_prose(cur, block, api_error=o.get("isApiErrorMessage"))
    return model, title, custom_title, context


def run_claude():
    config = profile_setting("CLAUDE_CONFIG_DIR") or join(profile_home(), ".claude")
    base = join(config, "projects")
    session_id = SEL_ID
    if PID and not session_id:
        with suppress(OSError, ValueError):
            with open(join(config, "sessions", f"{PID}.json")) as f:
                owner = json.load(f)
            if str(owner.get("pid")) == str(PID):
                session_id = owner.get("sessionId")

    def claude_id(p):
        return splitext(basename(p))[0].lower()

    path = None
    cands = None
    pdir = join(base, re.sub(r"[^A-Za-z0-9]", "-", CWD)) if CWD else None
    if (
        PID
        and not SEL_ID
        and not RESET_AT
        and session_id
        and PREV_PATH
        and isfile(PREV_PATH)
    ):
        if claude_id(PREV_PATH) == session_id.lower() and (
            not pdir or dirname(PREV_PATH) == pdir
        ):
            path = PREV_PATH

    if not path:
        import glob

        paths = []
        if pdir:
            if os.path.isdir(pdir):
                paths = glob.glob(join(pdir, "*.jsonl"))
        else:
            paths = glob.glob(join(base, "*/*.jsonl"))
        if LAUNCH_ID and not RESET_AT:
            paths = list(
                set(paths).union(glob.glob(join(base, "*", LAUNCH_ID + ".jsonl")))
            )
        paths = paths_after_reset(paths, lambda p: splitext(basename(p))[0])
        paths.sort(key=getmtime, reverse=True)
        if not paths:
            return no_session("no claude sessions")
        cands = [
            {
                "id": splitext(basename(p))[0],
                "title": splitext(basename(p))[0][:12],
                "updated": int(getmtime(p)),
            }
            for p in paths[:8]
        ]
        path = (
            next((p for p in paths if claude_id(p) == session_id.lower()), None)
            if session_id
            else launch_match(paths, claude_id, require_match=len(paths) > 1)
        )
    if not path or not os.path.exists(path):
        return no_session("no active claude session")
    st = os.stat(path)
    if is_fresh_stale(st.st_mtime, path):
        return no_session("no active claude session")

    sid = splitext(basename(path))[0]
    if cands is None:
        cands = [{"id": sid, "title": sid[:12], "updated": int(st.st_mtime)}]

    def read(events, state, saved, model, context):
        title, custom_title = saved.get("title"), saved.get("customTitle")
        seen_entries = set(saved.get("seenEntries") or [])
        seen_prompts = set(saved.get("seenPrompts") or [])
        prompt = saved.get("humanPrompt")
        for event in events:
            # Claude also marks literal XML and skill invocations as human input.
            # Only the local expansion identifies a command, sometimes on the next read.
            if (
                event.get("turnCompanion")
                and event.get("isMeta")
                and event.get("rowSource") == "local"
                and not event.get("isSidechain")
                and prompt
                and event.get("promptId") == prompt
                and state.turns
            ):
                row = state.turns[-1]
                text = row.get("text", "")
                if row["id"] == f"u-{event.get('parentUuid')}" and text.startswith(
                    "<command-message>"
                ):
                    state.turns[-1] = dict(row, text=claude_input(text) or text)
                    if (state.first_user or {}).get("id") == row["id"]:
                        state.first_user = state.turns[-1]
            if event.get("turnOrigin") == "human" and not event.get("isSidechain"):
                prompt = event.get("promptId")
            model, title, custom_title, context = _claude_step(
                event,
                state,
                model,
                title,
                custom_title,
                context,
                seen_entries,
                seen_prompts,
            )
        return (
            model,
            context,
            custom_title or title or state.title(),
            {
                "title": title,
                "customTitle": custom_title,
                "seenEntries": list(seen_entries),
                "seenPrompts": list(seen_prompts),
                "humanPrompt": prompt,
            },
        )

    return jsonl_history(sid, path, st, read, cands)


PI_PROGRESS_ENV = {}


def pi_sources():
    # Pi resolves these from the agent's environment, which may differ from hc.
    keys = (
        "PI_CODING_AGENT_DIR",
        "PI_CODING_AGENT_SESSION_DIR",
        "HOME",
        "USERPROFILE",
        "PI_SUBAGENTS_TEMP_ROOT",
        "TMPDIR",
    )
    env = {k: os.environ.get(k) for k in keys}
    argv = REQ.get("piSessionArgs") or []
    started_ms = CREATED_MS
    if PID and os.name != "nt":
        proc = Path("/proc") / str(PID)
        with suppress(OSError, ValueError):
            foreground = os.fsdecode((proc / "cmdline").read_bytes()).split("\0")
            if REQ.get("piSessionArgs") is None:
                argv = (
                    foreground[: foreground.index("--")]
                    if "--" in foreground
                    else foreground
                )
        with suppress(OSError):
            process_env = {}
            for setting in (proc / "environ").read_bytes().split(b"\0"):
                k, _, v = setting.partition(b"=")
                if os.fsdecode(k) in keys:
                    process_env[os.fsdecode(k)] = os.fsdecode(v)
            env = process_env
    PI_PROGRESS_ENV.update(env)

    def option(name):
        for index in range(len(argv) - 2, -1, -1):
            if argv[index] == name:
                return argv[index + 1]
        return None

    session = option("--session")
    requested_id = option("--session-id")
    resumed = (
        IS_RESUMED
        or bool(session or requested_id)
        or any(arg in ("--continue", "-c", "--resume", "-r") for arg in argv)
    )
    if "--no-session" in argv:
        return {}, started_ms, resumed, None, False
    home = Path(env.get("HOME") or env.get("USERPROFILE") or Path.home())

    def anchored(value, base):
        value = str(value)
        if value == "~" or value.startswith(("~/", "~\\")):
            return home / value[2:]
        return Path(base) / value

    launch_cwd = REQ.get("piLaunchCwd") or CWD
    agent_dir = anchored(env.get(keys[0]) or "~/.pi/agent", launch_cwd)
    custom_dir = option("--session-dir") or env.get(keys[1])
    if not custom_dir:
        for settings in (Path(CWD) / ".pi/settings.json", agent_dir / "settings.json"):
            try:
                custom_dir = json.loads(settings.read_text(encoding="utf8")).get(
                    "sessionDir"
                )
            except (OSError, ValueError, AttributeError):
                continue
            if isinstance(custom_dir, str) and custom_dir:
                break
    custom = isinstance(custom_dir, str) and bool(custom_dir)

    def header(path):
        if not path.is_file():
            return {}
        try:
            with path.open("rb") as stream:
                return _json_row(stream.readline(65536))
        except OSError:
            return {}

    roots = {CWD} if CWD else set()
    explicit = None
    if session:
        # The foreground process may have started inside a shell that changed
        # directory since its terminal was created. Prefer its actual cwd.
        for anchor in dict.fromkeys((CWD, launch_cwd)):
            path = anchored(session, anchor).resolve()
            meta = header(path)
            if meta.get("type") == "session" and isinstance(meta.get("cwd"), str):
                explicit = path
                roots.add(meta["cwd"])
                break
    preferred = str(explicit) if explicit else None
    stores = set()
    if custom:
        stores.add(anchored(custom_dir, CWD))
    else:
        for root in roots:
            encoded = "--" + re.sub(r"[/\\:]", "-", re.sub(r"^[/\\]", "", root)) + "--"
            stores.add(agent_dir / "sessions" / encoded)
    if explicit:
        # Pi saves /new next to the originally opened file, even when its
        # saved project differs from the shell's working directory.
        stores.add(explicit.parent)
    candidates = {p for directory in stores for p in directory.glob("*.jsonl")}
    if not stores and not CWD:
        candidates.update((agent_dir / "sessions").glob("*/*.jsonl"))
    if explicit:
        candidates.add(explicit)
    matches, id_matches = {}, []
    roots = {normcase(normpath(r)) for r in roots}
    for path in candidates:
        meta = header(path)
        if meta.get("type") == "session":
            saved = meta.get("cwd")
            if not isinstance(saved, str) or (
                roots and normcase(normpath(saved)) not in roots
            ):
                continue
            sid = meta.get("id")
            if isinstance(sid, str) and (
                sid == requested_id
                or (session and not explicit and sid.startswith(session))
            ):
                id_matches.append(str(path))
        elif custom or explicit or not meta:
            continue
        parent = meta.get("parentSession")
        matches[str(path)] = (
            meta.get("id") if meta.get("type") == "session" else None,
            meta.get("cwd", CWD),
            parent if isinstance(parent, str) else None,
        )
    if not preferred and len(id_matches) == 1:
        preferred = id_matches[0]
    return matches, started_ms, resumed, preferred, bool(session or requested_id)


_PI_NONWORD_RE = re.compile(r"[\W_]+")
_PI_ASCII_DEL = bytes(
    b for b in range(128) if not (48 <= b <= 57 or 65 <= b <= 90 or 97 <= b <= 122)
)
_PI_ASCII_DEL_HIGH = _PI_ASCII_DEL + bytes(range(128, 256))
_PI_ASCII_LOWER = bytes.maketrans(
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZ", b"abcdefghijklmnopqrstuvwxyz"
)


def _tail_bytes(path, size):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            end = f.tell()
            f.seek(max(0, end - size))
            raw = f.read()
            if end <= size:
                # A clone's parentSession names another log, never the visible turn.
                first, _, rest = raw.partition(b"\n")
                if _json_row(first).get("type") == "session":
                    return rest
            return raw
    except OSError:
        return b""


def _pi_exact_hits(raw, cand_samples):
    b_low = raw.translate(_PI_ASCII_LOWER, _PI_ASCII_DEL)
    has_weird = b"\xc4\xb0" in b_low or b"\xe2\x84\xaa" in b_low
    hits = set()
    undecided = []
    b_asc = None
    for s in cand_samples:
        sb = s.encode("utf-8")
        if sb in b_low:
            hits.add(s)
            continue
        if has_weird or not s.isascii():
            undecided.append(s)
            continue
        if b_asc is None:
            b_asc = raw.translate(_PI_ASCII_LOWER, _PI_ASCII_DEL_HIGH)
        if sb in b_asc:
            undecided.append(s)
    if undecided:
        tail = _PI_NONWORD_RE.sub("", raw.decode("utf-8", "replace").lower())
        for s in undecided:
            if s in tail:
                hits.add(s)
    return hits


def _pi_needles(sample):
    if sample.isascii():
        return [sample.encode("ascii")], []
    ascii_parts = [s.encode("ascii") for s in re.findall(r"[a-z0-9]{4,}", sample)]
    raw_parts = [
        c.encode("utf-8")
        for c in dict.fromkeys(sample)
        if not c.isascii() and c.lower() == c.upper()
    ][:6]
    return ascii_parts, raw_parts


def _pi_possible(raw, probes):
    # U+0130 and U+212A can introduce ASCII letters only after Unicode lowercasing.
    if b"\xc4\xb0" in raw or b"\xe2\x84\xaa" in raw:
        yield from probes
        return
    plain = (
        raw.translate(_PI_ASCII_LOWER, _PI_ASCII_DEL_HIGH)
        if any(a for a, _ in probes.values())
        else b""
    )
    for sample, (ascii_parts, raw_parts) in probes.items():
        if all(s in plain for s in ascii_parts) and all(s in raw for s in raw_parts):
            yield sample


def pi_session_match(
    paths, samples, started_ms, preferred, has_selector, prev_path=None
):
    if SEL_ID:
        selected = [p for p in paths if basename(p) == SEL_ID]
        return (selected[0] if len(selected) == 1 else None), len(selected) > 1
    if not has_selector and len(paths) == 1:
        return paths[0], False
    if not samples:
        match = (
            pick_by_fingerprint(paths, require_match=True) if len(paths) <= 6 else None
        )
        if match:
            return match, False
        if (
            not FPS
            and preferred in paths
            and not RESET_AT
            and not any(
                p != preferred and getmtime(p) * 1000 >= started_ms - 5000
                for p in paths
            )
        ):
            return preferred, False
        return None, False
    # Match the terminal's rendered letters and digits. Markdown punctuation,
    # TUI borders, wrapping and JSON quoting often hide every verbatim match.
    # Refuse ties and insist on evidence unique to this file.
    # Long-lived workspaces can have hundreds of sessions. Compare every
    # candidate within the read budget instead of dropping the entire lookup.
    tail_size = min(512 * 1024, (32 * 1024 * 1024) // len(paths))
    probe_first = (
        prev_path
        if prev_path in paths
        else (preferred if preferred in paths else paths[0])
    )
    hits0 = _pi_exact_hits(_tail_bytes(probe_first, tail_size), samples)
    probes = {s: _pi_needles(s) for s in samples}
    # Enough unique rows to beat even a candidate containing every other sample.
    pool = sorted(hits0, key=lambda s: (not s.isascii(), -len(s)))
    if pool:
        need = max(1 if len(pool[0]) >= 32 else 2, len(probes) - len(pool) + 1)
        if need <= len(pool):
            witnesses = {s: probes[s] for s in pool[:need]}
            if not any(
                any(_pi_possible(_tail_bytes(p, tail_size), witnesses))
                for p in paths
                if p != probe_first
            ):
                return probe_first, False

    raws = {}
    entries = [(probe_first, hits0, True)] if hits0 else []
    for p in paths:
        if p == probe_first:
            continue
        raw = _tail_bytes(p, tail_size)
        possible = set(_pi_possible(raw, probes))
        if possible:
            raws[p] = raw
            entries.append((p, possible, False))
    while True:
        entries.sort(key=lambda pair: len(pair[1]), reverse=True)
        if not entries or not entries[0][1]:
            return None, False
        bp, bh, b_exact = entries[0]
        if not b_exact:
            entries[0] = (bp, _pi_exact_hits(raws[bp], bh), True)
            continue
        refined_tie = False
        for i in range(1, len(entries)):
            op, oh, o_exact = entries[i]
            if len(oh) >= len(bh):
                if not o_exact:
                    entries[i] = (op, _pi_exact_hits(raws[op], oh), True)
                    refined_tie = True
                    break
                return None, len(bh) >= 2 or any(len(s) >= 32 for s in bh)
        if refined_tie:
            continue
        unique = bh.difference(*(oh for _, oh, _ in entries[1:]))
        if len(unique) >= 2 or any(len(s) >= 32 for s in unique):
            return bp, False
        refined_overlap = False
        for i in range(1, len(entries)):
            op, oh, o_exact = entries[i]
            if not o_exact and (bh & oh):
                entries[i] = (op, _pi_exact_hits(raws[op], oh), True)
                refined_overlap = True
                break
        if refined_overlap:
            continue
        return None, len(bh) >= 2 or any(len(s) >= 32 for s in bh)


def _pi_content(msg):
    content = msg.get("content")
    if isinstance(content, list):
        return "\n".join(text_blocks(content))
    return as_text(content)


def _pi_text(msg):
    return _PI_NONWORD_RE.sub("", _pi_content(msg).lower())


def _pi_navigation_text(rows):
    return "".join(rows).removesuffix(
        "thisprojectisnottrustedprojectpiresourcesandpackagesareignoreduse"
        "trusttosaveatrustdecisionthenrestartpi"
    )


def _pi_tree_leaves(path, recent):
    from itertools import accumulate

    # Pi's /tree without a summary changes the active leaf in memory only.
    marker = "navigatedtoselectedpoint"
    if marker not in recent:
        return set()
    rows = recent[: len(recent) - recent[::-1].index(marker) - 1]
    screen = _pi_navigation_text(rows)
    summary = "branchbranchsummaryctrlotoexpand"
    summarized = screen.endswith(summary)
    screen = screen.removesuffix(summary)
    boundaries = list(accumulate(map(len, rows), initial=0))
    edges = set(boundaries)
    rows = rows[: boundaries.index(len(screen))] if len(screen) in edges else []
    prompts, matches, summaries = {}, set(), {}
    tip = None
    with open(path, "rb") as stream:
        for row in map(_json_row, stream):
            if not isinstance(row.get("id"), str):
                continue
            key, parent = row["id"], row.get("parentId")
            if parent is not None and not isinstance(parent, str):
                continue
            tip = key
            if row.get("type") == "branch_summary":
                if summarized:
                    if parent in matches:
                        summaries[key] = parent
                elif isinstance(row.get("summary"), str):
                    text = _PI_NONWORD_RE.sub("", row["summary"].lower())
                    if (len(screen) >= 32 and text.endswith(screen)) or (
                        text and screen.endswith("branchbranchsummary" + text)
                    ):
                        summaries[key] = parent
                continue
            msg = row.get("message")
            if row.get("type") != "message" or not isinstance(msg, dict):
                continue
            if msg.get("role") == "user":
                text = _pi_text(msg)
                if text and text in screen:
                    prompts[key] = text
            elif (
                msg.get("role") == "bashExecution"
                and rows
                and _pi_shell_matches(msg, rows, edges, True)
            ):
                matches.add(key)
            elif msg.get("role") == "assistant":
                prompt = prompts.get(parent)
                reply = _pi_text(msg)
                end = len(screen) - len(reply)
                if len(screen) >= 32 and reply.endswith(screen):
                    matches.add(key)
                elif (
                    prompt
                    and reply
                    and end in edges
                    and end - len(prompt) in edges
                    and screen.endswith(prompt + reply)
                ):
                    matches.add(key)
    if summarized:
        matches = set(summaries)
    elif tip in summaries and matches == {summaries[tip]}:
        return {tip}
    else:
        matches.update(summaries)
    return matches


def _pi_row_ends(screen, edges, value):
    for start in edges:
        end = start + len(value)
        if end in edges and screen.startswith(value, start):
            yield end


def pi_visible_turn(paths, recent, copies, resumed):
    from itertools import accumulate

    if not recent or not paths:
        return None, False
    screen = _pi_navigation_text(recent) if resumed else "".join(recent)
    edges = set(accumulate(map(len, recent), initial=0))
    tail_size = min(65536, (8 * 1024 * 1024) // len(paths))
    matches = set()
    latest = 0

    def record(path, end):
        nonlocal latest
        if end > latest:
            latest = end
            matches.clear()
        if end == latest:
            matches.add(path)

    for path in paths:
        reply = None
        compacted = False
        for line in reversed(_tail_bytes(path, tail_size).splitlines()):
            try:
                row = json.loads(line)
            except ValueError:
                break
            if not isinstance(row, dict):
                continue
            if row.get("type") == "compaction" and reply is None and not compacted:
                compacted = True
                summary = row.get("summary")
                if (
                    isinstance(summary, str)
                    and len(screen) >= 32
                    and _PI_NONWORD_RE.sub("", summary.lower()).endswith(screen)
                ):
                    record(path, len(screen))
                    break
            if row.get("type") != "message":
                continue
            msg = row.get("message")
            if (
                reply is None
                and isinstance(msg, dict)
                and msg.get("role") == "bashExecution"
            ):
                if _pi_shell_matches(
                    msg, recent, edges, path == PREV_PATH and not resumed
                ):
                    record(path, len(screen))
                    break
                # Pi appends the shell result on completion, even after a later chat turn.
                command = _PI_NONWORD_RE.sub("", _pi_shell(msg)[0].lower())
                if command and any(
                    end < len(screen) for end in _pi_row_ends(screen, edges, command)
                ):
                    continue
                break
            expected = "assistant" if reply is None else "user"
            if not isinstance(msg, dict) or msg.get("role") != expected:
                break
            value = _pi_text(msg)
            if not value:
                break
            if reply is None:
                if len(screen) >= 32 and value.endswith(screen):
                    record(path, len(screen))
                    break
                reply = value
                parent = row.get("parentId")
                continue
            if parent and row.get("id") != parent:
                break
            # Both messages can wrap, but their boundaries must still be whole terminal rows.
            for end in _pi_row_ends(screen, edges, value + reply):
                if end - len(reply) in edges:
                    record(path, end)
            break
    if candidates := matches.intersection(copies):
        ancestors = set()
        for child in candidates:
            while child in copies and copies[child] not in ancestors:
                child = copies[child]
                ancestors.add(child)
        matches = candidates - ancestors
    return (next(iter(matches)) if len(matches) == 1 else None), len(matches) > 1


def _pi_info_leaf(path, info):
    # /session counts every saved message across branches in this Pi process.
    # Another terminal can have appended beyond that in-memory snapshot.
    total = users = assistants = 0
    key = None
    with open(path, "rb") as stream:
        for row in map(_json_row, stream):
            msg = row.get("message")
            if row.get("type") != "message" or not isinstance(msg, dict):
                continue
            if total == info["total"]:
                return isinstance(key, str), key
            key = row.get("id")
            total += 1
            users += msg.get("role") == "user"
            assistants += msg.get("role") == "assistant"
            if total == info["total"] and (
                users != info["users"] or assistants != info["assistants"]
            ):
                return False, None
    return total == info["total"], None


def local_json(path):
    try:
        if path.is_symlink() or not path.is_file():
            return {}
        with path.open("rb") as stream:
            raw = stream.read(2 * 1024 * 1024)
        value = json.JSONDecoder().raw_decode(raw.decode("utf-8", "ignore").lstrip())[0]
        return as_dict(value)
    except (OSError, ValueError, RecursionError):
        return {}


def pi_goal_summary(goal):
    if not isinstance(goal, dict) or not isinstance(goal.get("objective"), str):
        return None
    tasks = []

    def visit(items, depth):
        for item in object_rows(items):
            if not isinstance(item.get("title"), str):
                continue
            tasks.append(
                {
                    "title": short(item["title"], 240),
                    "status": short(item.get("status"), 32),
                    "current": bool(
                        item.get("id") and item["id"] == goal.get("currentTaskId")
                    ),
                    "depth": depth,
                }
            )
            if depth < 12:
                visit(item.get("subtasks"), depth + 1)

    task_list = goal.get("taskList")
    if isinstance(task_list, dict):
        visit(task_list.get("tasks"), 0)
    return {
        "id": goal.get("id"),
        "objective": short(goal["objective"], 800),
        "status": short(goal.get("status"), 32),
        "tasks": tasks[:80],
        "total": len(tasks),
        "done": sum(t["status"] == "complete" for t in tasks),
        "skipped": sum(t["status"] == "skipped" for t in tasks),
        "current": next((t["title"] for t in tasks if t["current"]), None),
        "reason": short(goal.get("pauseReason"), 320),
        "verify": short(goal.get("verificationContract"), 400),
    }


def pi_progress(sid, source):
    if not isinstance(source, dict) or source.get("sessionId") != sid:
        return {}

    goal_id = source.get("goalId")
    files = []
    if isinstance(goal_id, str) and goal_id:
        root = (
            Path(source["storageRoot"])
            if source.get("storageRoot")
            else Path(source.get("cwd") or CWD) / ".pi" / "goals"
        )
        suffix = re.sub(r"[^a-zA-Z0-9_-]", "_", goal_id)[:80]
        for folder, prefix in [(root, "active_goal_"), (root / "archived", "goal_")]:
            if not folder.is_symlink():
                _EXTRA_WATCH_PATHS.append(folder)
                files.extend(
                    ("goal", p)
                    for p in sorted(
                        folder.glob(prefix + "*_" + suffix + ".md"), reverse=True
                    )[:4]
                )
    runs = source.get("runs") or []
    calls = source.get("calls") or []
    if runs or calls:
        from urllib.parse import quote

        custom = PI_PROGRESS_ENV.get("PI_SUBAGENTS_TEMP_ROOT")
        scope = (
            "uid-" + str(os.getuid())
            if hasattr(os, "getuid")
            else "user-"
            + (
                re.sub(
                    r"[^a-zA-Z0-9._-]+", "-", os.environ.get("USERNAME", "unknown")
                ).strip("-")
                or "unknown"
            )
        )
        base = (
            Path(custom)
            if custom
            else Path(PI_PROGRESS_ENV.get("TMPDIR") or tempfile.gettempdir())
            / ("pi-subagents-" + scope)
        )
        base = base / "async-subagent-runs"
        # A run can already be working while its tool invocation is still open.
        run_ids = dict.fromkeys(
            r for r in runs if isinstance(r, str) and re.fullmatch(r"[\w-]{1,160}", r)
        )
        for call in calls:
            if not isinstance(call, str) or not call:
                continue
            # pi-subagents uses encodeURIComponent for portable names and a digest otherwise.
            segment = quote(call, safe="-_.!~*'()")
            if (
                len(segment) > 255
                or segment.endswith(".")
                or "%5C" in segment.upper()
                or re.search(r"\.[A-Za-z][A-Za-z0-9]{0,7}$", segment)
                or re.match(
                    r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", segment, re.I
                )
            ):
                segment = "~sha256-" + hashlib.sha256(call.encode()).hexdigest()
            active = base / ".active-runs" / "tool-calls" / segment
            terminal = base / ".terminal-runs" / "@tool-calls" / segment
            _EXTRA_WATCH_PATHS.extend((active, terminal))
            for marker in active.glob("*"):
                if re.fullmatch(r"[\w-]{1,160}", marker.name):
                    run_ids[marker.name] = None
            for marker in terminal.glob("*.json"):
                rid = local_json(marker).get("runId")
                if isinstance(rid, str) and re.fullmatch(r"[\w-]{1,160}", rid):
                    run_ids[rid] = None
        files += [
            ("run", base / rid / "status.json")
            for rid in run_ids
            if not (base / rid).is_symlink()
        ]
    readable = []
    for kind, p in files:
        _EXTRA_WATCH_PATHS.append(p)
        with suppress(OSError):
            readable.append((kind, p, rev_for_file(p)))
    stamp = hashlib.sha256(
        json.dumps([(str(p), rev) for _, p, rev in readable]).encode()
    ).hexdigest()
    if (
        REQ.get("progressRev") == stamp
        and PREV_REV
        and source == REQ.get("progressSource")
    ):
        return {"progressRev": stamp}
    goal, members = None, []
    for kind, p, _ in readable:
        value = local_json(p)
        if kind == "goal":
            if not goal and value.get("id") == goal_id:
                goal = pi_goal_summary(value)
            continue
        if value.get("sessionId") not in (
            source.get("owner"),
            source.get("path"),
        ) or not value.get("sessionId"):
            continue
        steps = value.get("steps")
        if not isinstance(steps, list) or not steps:
            steps = [
                {"agent": value.get("mode") or "Subagent", "status": value.get("state")}
            ]
        for step in object_rows(steps):
            members.append(
                {
                    "name": short(
                        step.get("agent") or step.get("sessionName") or "Subagent", 90
                    ),
                    "status": short(step.get("status") or value.get("state"), 32),
                    "detail": short(
                        step.get("progressText")
                        or step.get("description")
                        or step.get("sessionName"),
                        300,
                    ),
                }
            )
    return {"progressRev": stamp, "progress": {"goal": goal, "members": members}}


def _pi_shell(msg):
    command = msg.get("command")
    output = msg.get("output")
    code = msg.get("exitCode")
    status = "returned"
    if msg.get("cancelled"):
        status = "interrupted"
    elif type(code) is int:
        status = "failed" if code else "completed"
    return (
        as_text(command).strip(),
        as_text(output),
        status,
        code,
    )


def _pi_shell_matches(msg, rows, edges, previous):
    command, output, status, code = _pi_shell(msg)
    cmd = _PI_NONWORD_RE.sub("", command.lower())
    if not cmd:
        return False
    path = msg.get("fullOutputPath")
    if msg.get("truncated") and isinstance(path, str) and path:
        marker = "outputtruncatedfulloutput" + _PI_NONWORD_RE.sub("", path.lower())
        if len(marker) >= 32 and "".join(rows).endswith(marker):
            return True
    suffix = (
        "cancelled"
        if status == "interrupted"
        else f"exit{code}"
        if status == "failed"
        else ""
    )
    if suffix:
        if rows[-1] != suffix:
            return False
        rows = rows[:-1]
    clipped = False
    for size in range(1, min(3, len(rows)) + 1):
        if re.fullmatch(
            r"\d+morelines?ctrlotoexpand|ctrlotocollapse", "".join(rows[-size:])
        ):
            rows = rows[:-size]
            clipped = True
            break
    text = _PI_NONWORD_RE.sub("", result_text(output).lower())
    screen = "".join(rows)
    if len(screen) >= 32 and text.endswith(screen):
        return True
    for start in _pi_row_ends(screen, edges, cmd):
        tail = screen[start:]
        if (tail or suffix or len(cmd) >= 32 or previous) and (
            text.endswith(tail) if clipped and tail else text == tail
        ):
            return True
    return False


class PiState(TurnState):
    def __init__(self, session, ckpt=None):
        super().__init__(ckpt)
        saved = ckpt or {}
        self.model = saved.get("model")
        self.provider = saved.get("provider")
        self.thinking_lvl = saved.get("thinkingLvl")
        self.legacy_goal = saved.get("legacyGoal")
        self.sync_members = list(saved.get("syncMembers") or [])
        self.source = dict(saved.get("source") or session)
        for key in ("calls", "runs"):
            self.source[key] = list(self.source.get(key) or [])

    def record_subagent(self, call_id, details):
        if not isinstance(details, dict):
            return
        rid = details.get("asyncId") or details.get("runId")
        if isinstance(rid, str):
            self.source["runs"].append(rid)
            if call_id in self.source["calls"]:
                self.source["calls"].remove(call_id)
        if details.get("asyncId"):
            return
        for result in object_rows(details.get("results")):
            code = result.get("exitCode")
            if result.get("agent") and isinstance(code, int):
                self.sync_members.append(
                    {
                        "name": short(result["agent"]),
                        "detail": short(result.get("task"), 300),
                        "status": "complete" if code == 0 else "failed",
                    }
                )

    def step(self, o):
        t = o.get("type")
        if t == "custom":
            data = o.get("data")
            if isinstance(data, dict) and o.get("customType") == "pi-goal-focus":
                self.source["goalId"] = data.get("focusedGoalId")
                self.source["storageRoot"] = (
                    data.get("storageRoot")
                    if isinstance(data.get("storageRoot"), str)
                    else None
                )
                self.legacy_goal = None
            elif (
                isinstance(data, dict)
                and o.get("customType") == "pi-goal-state"
                and "goalId" not in self.source
            ):
                self.legacy_goal = pi_goal_summary(data.get("goal"))
        elif t == "model_change":
            self.model = o.get("modelId") or self.model
            self.provider = o.get("provider") or self.provider
        elif t == "thinking_level_change":
            self.thinking_lvl = o.get("thinkingLevel") or self.thinking_lvl
        elif t in ("compaction", "branch_summary"):
            title = "Branch summary" if t == "branch_summary" else "Context compacted"
            notice(self.ensure_cur(), title, o.get("summary"))
        elif t == "custom_message" and o.get("display") is True:
            title = str(o.get("customType") or "Session notice")[:100]
            notice(self.ensure_cur(), title, _pi_content(o))
        elif t == "message" and isinstance(o.get("message"), dict):
            self.message(o["message"], o.get("timestamp"))

    def message(self, msg, timestamp):
        role = msg.get("role")
        c = msg.get("content")
        if role == "bashExecution":
            command, output, status, code = _pi_shell(msg)
            if not command:
                return
            excluded = msg.get("excludeFromContext")
            self.add_user(("!!" if excluded else "!") + command)
            shell_result(
                self.ensure_cur(ts=timestamp),
                output,
                status,
                code,
                excluded,
                msg.get("truncated"),
                msg.get("fullOutputPath"),
            )
        elif role == "user":
            txt = _pi_content(msg).strip()
            attachments = sum(b.get("type") == "image" for b in object_rows(c))
            if txt or attachments:
                self.add_user(txt, attachments=attachments, timestamp=timestamp)
        elif role == "toolResult":
            if msg.get("toolName") == "subagent":
                self.record_subagent(msg.get("toolCallId"), msg.get("details"))
            details = as_dict(msg.get("details"))
            answers = details.get("answers") or details.get("answer")
            if isinstance(answers, list) and any(isinstance(v, dict) for v in answers):
                answers = {
                    as_text(a.get("id")): a.get("label")
                    for a in object_rows(answers)
                    if a.get("id")
                }
            attach_result(
                self.get_pending(msg.get("toolCallId"), remove=True),
                c,
                "failed" if msg.get("isError") else "returned",
                answers,
            )
        elif role == "assistant":
            self.model = msg.get("model") or self.model
            self.provider = msg.get("provider") or self.provider
            cur = self.ensure_cur(self.model, timestamp)
            if isinstance(c, str):
                c = [{"type": "text", "text": c}]
            for block in object_rows(c):
                if block.get("type") == "toolCall":
                    if block.get("name") == "subagent" and isinstance(
                        block.get("id"), str
                    ):
                        self.source["calls"].append(block["id"])
                    record_call(
                        cur,
                        self.pending,
                        block.get("id"),
                        block.get("name", "tool"),
                        block.get("arguments"),
                    )
                else:
                    append_prose(cur, block)
            if msg.get("stopReason") == "error":
                notice(cur, "Provider error", msg.get("errorMessage"), failed=True)
            elif msg.get("stopReason") == "aborted":
                notice(cur, "Turn interrupted")


def _read_pi(path, session, leaf, use_ckpt, end):
    state = PiState(session, use_ckpt)
    if use_ckpt:
        leaf_id = use_ckpt.get("leafId")
        pi_v1 = bool(use_ckpt.get("piV1"))
        offset = use_ckpt["offset"]
        lines, new_offset, tail_hex = _read_jsonl(path, offset, end)
        for o in map(_json_row, lines):
            if not o or o.get("type") == "session":
                continue
            key = o.get("id")
            if isinstance(key, str) and "parentId" in o:
                if (leaf_id is not None and o.get("parentId") != leaf_id) or pi_v1:
                    raise AbortIncremental()
                leaf_id = key
            else:
                if leaf_id is not None:
                    raise AbortIncremental()
                pi_v1 = True
            state.step(o)
        return state, new_offset, tail_hex, leaf_id, pi_v1

    with open(path, "rb") as stream:
        nodes, sequential = {}, []
        leaf_id = None
        linear = not leaf
        new_offset = 0
        while (off := stream.tell()) < end:
            raw_line = stream.readline(end - off)
            if not raw_line:
                raise OSError("Session changed while reading history")
            new_offset = off + len(raw_line) if raw_line.endswith(b"\n") else 0
            row = _json_row(raw_line)
            if not row or row.get("type") == "session":
                continue
            key = row.get("id")
            if isinstance(key, str) and "parentId" in row:
                parent_id = row.get("parentId")
                if linear and (
                    sequential
                    or key in nodes
                    or (leaf_id is None and parent_id is not None)
                    or (leaf_id is not None and parent_id != leaf_id)
                ):
                    linear = False
                nodes[key] = (off, parent_id)
                leaf_id = key
            elif leaf_id is None:
                sequential.append(off)
            else:
                continue
            if linear:
                state.step(row)
        if leaf:
            leaf_id = leaf
        pi_v1 = leaf_id is None
        if not linear:
            state = PiState(session)
            if pi_v1:
                offsets = sequential
            else:
                offsets, visited = [], set()
                cur_leaf = leaf_id
                while (
                    isinstance(cur_leaf, str)
                    and cur_leaf in nodes
                    and cur_leaf not in visited
                ):
                    visited.add(cur_leaf)
                    off, cur_leaf = nodes[cur_leaf]
                    offsets.append(off)
                offsets.reverse()
            for off in offsets:
                stream.seek(off)
                o = json.loads(stream.readline(end - off))
                state.step(o)
    return state, new_offset, _tail_hex(path, new_offset), leaf_id, pi_v1


def run_pi():
    headers, started_ms, resumed, preferred, has_selector = pi_sources()
    interactive_resume = bool(REQ.get("piResumed"))
    info = REQ.get("piInfo") if not SEL_ID else None
    previous_id = REQ.get("lastResolvedSession") or (PREV_SID if PREV_PATH else None)
    paths = paths_after_reset(list(headers), basename)
    stats = {p: os.stat(p) for p in paths}
    paths.sort(key=lambda p: (stats[p].st_mtime, p), reverse=True)
    if not paths:
        return no_session("no pi sessions")

    cands = [
        {
            "id": basename(p),
            "title": basename(p).split("_")[-1].replace(".jsonl", "")[:12],
            "updated": int(stats[p].st_mtime),
        }
        for p in paths[:8]
    ]
    samples = [
        s for s in REQ.get("piScreen", []) if isinstance(s, str) and len(s) >= 18
    ]
    recent = [s for s in REQ.get("piRecent", []) if isinstance(s, str) and s]
    moving = bool(REQ.get("piTree"))
    display_change = recent and recent[-1] in {
        "tooloutputexpanded",
        "tooloutputcollapsed",
        "thinkingblockshidden",
        "thinkingblocksvisible",
    }
    if display_change:
        marker = recent.pop()
        samples = [s for s in samples if s != marker]
    keep_prev = bool(display_change or REQ.get("keepPrevOnStreaming")) and not (
        RESET_AT or interactive_resume or moving or SEL_ID
    )
    prior = REQ.get("progressSource") or {}
    navigation = prior.get("navigation")
    # Unchanged screen, process and candidate revisions mean the same answer.
    stamps = {p: f"{s.st_ino}:{s.st_mtime_ns}:{s.st_size}" for p, s in stats.items()}
    digest = hashlib.sha256(
        json.dumps(
            [
                PID,
                CWD,
                SEL_ID,
                resumed,
                interactive_resume,
                info,
                previous_id,
                started_ms,
                preferred,
                has_selector,
                MAX_TURNS,
                stamps,
                samples,
                recent,
                moving,
                navigation,
                FPS,
                keep_prev,
            ]
        ).encode()
    ).hexdigest()
    previous = PREV_REV.split(":", 3) if isinstance(PREV_REV, str) else []
    if len(previous) == 4 and previous[:2] == ["pi", digest]:
        res = {
            "ok": True,
            "unchanged": True,
            "rev": PREV_REV,
            "historyRev": previous[2],
            "sessionId": previous[3],
            **pi_progress(previous[3], REQ.get("progressSource")),
        }
        if PREV_PATH and basename(PREV_PATH) == previous[3] and isfile(PREV_PATH):
            res["sessionPath"] = PREV_PATH
            res["sessionDir"] = dirname(PREV_PATH)
        return res
    info_leaf = None
    if info:
        selected = [p for p in paths if headers[p][0] == info["id"]]
        if len(selected) != 1 or not info["total"]:
            return no_session("no unique pi session ID", ambiguous=bool(info["total"]))
        path = selected[0]
        valid, info_leaf = _pi_info_leaf(path, info)
        if not valid:
            return no_session("pi session counts differ", ambiguous=True)
        ambiguous = False
    else:
        path, ambiguous = pi_session_match(
            paths,
            samples,
            started_ms,
            None if interactive_resume else preferred,
            has_selector or interactive_resume,
            prev_path=PREV_PATH,
        )
    tree_match = None
    if not path and not SEL_ID and not interactive_resume:
        # /tree moves within the open file. The same turn can be the last one in a different copy.
        if moving:
            known = [p for p in paths if basename(p) == previous_id]
            if len(known) == 1:
                path = known[0]
            elif (
                not previous_id
                and sum(st.st_size for st in stats.values()) <= 32 * 1024 * 1024
            ):
                # After a reload, a selected branch can end before every file's tail.
                candidates = [
                    (p, key) for p in paths for key in _pi_tree_leaves(p, recent)
                ]
                if len(candidates) == 1:
                    path, tree_match = candidates[0]
        elif (
            navigation
            and PREV_PATH in stats
            and prior.get("path") == PREV_PATH
            and navigation["stamp"] == stamps[PREV_PATH]
        ):
            path = PREV_PATH
    if not path and not SEL_ID and not moving:
        notice = recent[-1] if interactive_resume and recent else None
        copied = notice in {"clonedtonewsession", "forkedtonewsession"}
        if copied or notice == "resumedsession":
            recent.pop()
        copies = {
            p: headers[p][2]
            for p in paths
            if headers[p][2] in stats
            and headers[p][2] != p
            and (
                (copied and stats[p].st_mtime * 1000 >= started_ms - 5000)
                or (not interactive_resume and previous_id == basename(p))
            )
        }
        path, tied = pi_visible_turn(paths, recent, copies, interactive_resume)
        ambiguous |= tied
    if not path and keep_prev and PREV_PATH in stats:
        path = PREV_PATH
    # Startup text can match archived tool output before Pi saves its first turn.
    # Check the winner, not the pool: pruning could make a sibling a singleton.
    if not path or (
        not resumed
        and not info
        and not interactive_resume
        and not SEL_ID
        and basename(path) != previous_id
        and stats[path].st_mtime * 1000 < started_ms - 5000
    ):
        return no_session("no active pi session", ambiguous=ambiguous)

    sid = basename(path)
    spath = str(path)
    leaf = info_leaf
    if navigation and prior.get("path") == spath and not interactive_resume:
        if navigation["stamp"] == stamps[path]:
            leaf = navigation["id"]
        else:
            moving = False
    if moving:
        matches = {tree_match} if tree_match else _pi_tree_leaves(path, recent)
        if len(matches) != 1:
            return no_session("no unique pi branch")
        leaf = next(iter(matches))
    # A redraw can change the matching evidence without changing the file.
    # Reconfirm ownership above, then skip replay and the large wire response.
    history = hashlib.sha256(
        json.dumps([PID, path, stamps[path], leaf, MAX_TURNS, cands]).encode()
    ).hexdigest()
    rev = ":".join(("pi", digest, history, sid))
    if len(previous) == 4 and previous[0] == "pi" and previous[2:] == [history, sid]:
        return unchanged(
            rev,
            sid,
            path,
            historyRev=history,
            **pi_progress(sid, REQ.get("progressSource")),
        )

    st = stats[path]
    owner, cwd, _ = headers[path]
    session = {"sessionId": sid, "owner": owner, "path": spath, "cwd": cwd}
    prev_ckpt, cpath = (None, None) if leaf else _load_ckpt("pi", path, st)
    for use_ckpt in (prev_ckpt, None) if prev_ckpt else (None,):
        try:
            state, new_offset, tail_hex, leaf_id, pi_v1 = _read_pi(
                path, session, leaf, use_ckpt, st.st_size
            )
            source_out = dict(state.source)
            if leaf:
                source_out["navigation"] = {"stamp": stamps[path], "id": leaf}
            for key in ("calls", "runs"):
                values = source_out[key]
                if isinstance(values, list):
                    source_out[key] = list(dict.fromkeys(values))[-48:]
            ckpt_meta = _checkpoint(
                new_offset,
                tail_hex,
                state.model,
                leafId=leaf_id,
                piV1=pi_v1,
                provider=state.provider,
                thinkingLvl=state.thinking_lvl,
                source=state.source,
                legacyGoal=state.legacy_goal,
                syncMembers=state.sync_members[-32:],
            )
            page = _finish_page_and_ckpt(
                state, path, st, rev, sid, prev_ckpt, cpath, ckpt_meta
            )
            disp_model = (
                f"{state.model} • {state.thinking_lvl}"
                if (state.model and state.thinking_lvl)
                else state.model
            )
            return transcript(
                sid,
                path,
                rev,
                page,
                cands,
                progressSource=source_out,
                legacyGoal=state.legacy_goal,
                syncMembers=state.sync_members[-32:],
                **pi_progress(sid, source_out),
                title=state.title(sid[:12]),
                model=disp_model,
                modelId=state.model,
                provider=state.provider,
                thinkingLevel=state.thinking_lvl,
                context=None,
                historyRev=history,
            )
        except AbortIncremental:
            continue


CODEX_SKIP_PREFIXES = (
    "# AGENTS.md instructions",
    "<INSTRUCTIONS>",
    "<environment_context>",
    "<permissions instructions>",
    "<collaboration_mode>",
    "<user_instructions>",
    "<skill>",
    "<turn_aborted>",
)


def codex_user_content(blocks):
    # Only the model-facing copy surrounds an image with path tags.
    wrappers = set()
    media = 0
    for i, block in enumerate(blocks):
        if block.get("type") not in ("input_image", "image"):
            continue
        media += 1
        if (
            0 < i < len(blocks) - 1
            and blocks[i + 1].get("text") == "</image>"
            and re.fullmatch(
                r'<image(?: name=\[Image #\d+\])?(?: path="[^\r\n]*")?>',
                as_text(blocks[i - 1].get("text")),
            )
        ):
            wrappers.update((i - 1, i + 1))
    text = "\n".join(
        t
        for i, block in enumerate(blocks)
        if i not in wrappers
        and block.get("type") in ("input_text", "text")
        and isinstance(t := block.get("text"), str)
        and t.strip()
        and not t.lstrip().startswith(CODEX_SKIP_PREFIXES)
    )
    return text, media


def codex_records(stream, offset=0, index_outputs=False):
    # Codex can log a prompt as event_msg, response_item or both, with generated
    # context sharing the response's turn_id. Reconcile only this input batch.
    batch_start = offset
    batch = []

    def flush(tail=None):
        events, native, skip, paired_turns = {}, {}, set(), set()
        # A user shell completion and its harness message can arrive in either order.
        shell_turns = {
            turn for row, _, turn, _ in batch if row["type"] == "shell" and turn
        }
        for index, (row, text, _, _) in enumerate(batch):
            if (
                row["type"] == "event_msg"
                and row["payload"].get("type") == "item_completed"
                and text is not None
            ):
                native.setdefault(text.strip(), []).append(index)
        for index, (row, text, _, _) in enumerate(batch):
            if row["type"] == "event_msg" and text is not None:
                if row["payload"].get("type") == "user_message" and native.get(
                    text.strip()
                ):
                    match = native[text.strip()].pop(0)
                    batch[match] = (
                        *batch[match][:3],
                        max(batch[match][3], batch[index][3]),
                    )
                    skip.add(index)
                    continue
                events.setdefault(text.strip(), []).append(index)
        for index, (row, text, turn_id, media) in enumerate(batch):
            if (
                text is None
                or row["type"] != "response_item"
                or not events.get(text.strip())
            ):
                continue
            match = events[text.strip()].pop(0)
            batch[match] = (*batch[match][:3], max(batch[match][3], media))
            skip.add(index)
            if turn_id:
                paired_turns.add(turn_id)
        for index, (row, text, turn_id, media) in enumerate(batch):
            if (
                index in skip
                or (row["type"] == "shell_message" and turn_id in shell_turns)
                or (
                    row["type"] == "response_item"
                    and turn_id
                    and turn_id in paired_turns
                )
            ):
                continue
            if text is not None:
                row = {
                    **row,
                    "type": "visible_user",
                    "text": text if text.strip() else "",
                    "attachments": media,
                }
            elif "shell" in row:
                row["shellTurn"] = turn_id
            yield row, tail
            tail = None
        batch.clear()

    for line in stream:
        if not batch:
            batch_start = offset
        offset += len(line)
        row = _json_row(line)
        if not isinstance(row.get("payload"), dict) or not isinstance(
            row.get("type"), str
        ):
            continue
        kind, payload = row.get("type"), row["payload"]
        pt = payload.get("type")
        item = payload.get("item")
        if (
            index_outputs
            and kind == "response_item"
            and pt in ("function_call_output", "custom_tool_call_output")
        ):
            row["_offset"] = offset - len(line)
        if (
            kind == "event_msg"
            and pt == "item_completed"
            and isinstance(item, dict)
            and item.get("type") == "CommandExecution"
            and item.get("source") == "user_shell"
        ):
            cmd = item.get("command")
            if isinstance(cmd, list) and cmd and all(isinstance(s, str) for s in cmd):
                cmd = (
                    cmd[-1]
                    if len(cmd) >= 3
                    and cmd[-2].lower() in ("-c", "-lc", "-command", "/c")
                    else " ".join(cmd)
                )
            if isinstance(cmd, str) and cmd.strip():
                row["type"] = "shell"
                row["shell"] = (
                    cmd.strip(),
                    item.get("aggregated_output"),
                    item.get("exit_code"),
                    item.get("status"),
                )
                batch.append((row, None, as_text(payload.get("turn_id")), 0))
                continue
        if (
            kind == "event_msg"
            and pt == "item_completed"
            and isinstance(item, dict)
            and item.get("type") == "UserMessage"
        ):
            content = list(object_rows(item.get("content")))
            text = "\n".join(text_blocks(content))
            media = sum(
                b.get("type") in ("image", "local_image", "localImage") for b in content
            )
            batch.append((row, text, None, media))
        elif kind == "event_msg" and pt == "user_message":
            text = payload.get("message") or ""
            if isinstance(text, str):
                media = sum(
                    len(as_list(payload.get(key))) for key in ("images", "local_images")
                )
                batch.append((row, text, None, media))
        elif (
            kind == "response_item"
            and pt == "message"
            and payload.get("role") == "user"
        ):
            blocks = list(object_rows(payload.get("content")))
            text, media = codex_user_content(blocks)
            meta = as_dict(payload.get("internal_chat_message_metadata_passthrough"))
            if meta.get("content_item_kinds") == ["shell.user_command"]:
                row["type"] = "shell_message"
                match = re.fullmatch(
                    r"<user_shell_command>\n<command>\n(.*?)\n</command>\n<result>\n"
                    r"Exit code: (-?\d{1,12})\nDuration: [^\n]+\nOutput:\n(.*)\n</result>\n</user_shell_command>",
                    text.strip(),
                    re.S,
                )
                if match:
                    row["shell"] = (match[1].strip(), match[3], int(match[2]), None)
                    text = None
            batch.append((row, text, as_text(meta.get("turn_id")), media))
        elif kind == "response_item" or pt in (
            "thread_rolled_back",
            "turn_aborted",
            "error",
            "task_started",
            "turn_started",
        ):
            yield from flush()
            yield row, None
        elif batch:
            batch.append((row, None, None, 0))
        else:
            yield row, None
    # A later append can still pair the final prompt with a second representation.
    yield from flush(batch_start)


class codex_stream:
    def __init__(self, path):
        self.path = path
        self.stream = None
        self.child = None
        self.decode_errors = ()

    def __enter__(self):
        if not self.path.endswith(".zst"):
            self.stream = open(self.path, "rb")
            return self.stream
        try:
            if sys.version_info < (3, 14):
                raise ImportError
            from compression import zstd
        except ImportError:
            import shutil
            import subprocess

            command = shutil.which("zstd")
            if not command:
                raise OSError(
                    "Compressed Codex history needs Python 3.14+ or zstd"
                ) from None
            self.child = subprocess.Popen(
                [command, "-dc", "--", self.path],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
            return self.child.stdout
        self.decode_errors = (EOFError, zstd.ZstdError)
        self.stream = zstd.open(self.path, "rb")
        return self.stream

    def __exit__(self, *exc):
        if self.child is not None:
            try:
                if self.child.stdout is not None:
                    self.child.stdout.close()
            finally:
                if self.child.poll() is None:
                    self.child.terminate()
                self.child.wait()
        elif self.stream is not None:
            self.stream.close()
        if isinstance(exc[1], self.decode_errors):
            raise OSError(f"Cannot read compressed Codex history: {exc[1]}") from exc[1]


def codex_input_segments(base, path):
    # A rewind creates another rollout whose history_base names a byte prefix
    # of a previous rollout. Never include the discarded suffix or guess a base.
    segments = [(path, None)]
    visited = {path}
    while True:
        current, limit = segments[-1]
        with codex_stream(current) as stream:
            header = stream.readline(limit if limit is not None else -1)
        meta = json.loads(header).get("payload", {}) if header.strip() else {}
        parent = meta.get("history_base")
        if not parent:
            break
        uid, stop = parent.get("thread_id"), parent.get("end_byte_offset")
        if (
            not isinstance(uid, str)
            or not re.fullmatch(r"[0-9a-fA-F-]{36}", uid)
            or type(stop) is not int
            or stop < 0
        ):
            return None
        if not stop:
            break
        import glob

        matches = []
        for root in (
            join(base, "*", "*", "*"),
            join(dirname(base), "archived_sessions"),
        ):
            for separator in ("-", "_"):
                stem = join(root, "rollout-*" + separator + uid + ".jsonl")
                matches.extend(glob.glob(stem) or glob.glob(stem + ".zst"))
        if len(matches) != 1 or matches[0] in visited:
            return None
        # Offsets refer to complete JSONL records; a replaced/truncated base
        # must not silently contribute an unrelated prefix.
        if not matches[0].endswith(".zst"):
            with open(matches[0], "rb") as stream:
                stream.seek(stop - 1)
                if stream.read(1) != b"\n":
                    return None
        visited.add(matches[0])
        segments.append((matches[0], stop))
    return list(reversed(segments))


def codex_lines(path, limit):
    with codex_stream(path) as stream:
        for line in stream:
            if limit is not None:
                limit -= len(line)
                if limit < 0:
                    raise ValueError("Invalid Codex history prefix")
            yield line
            if limit == 0:
                if not line.endswith(b"\n"):
                    raise ValueError("Incomplete Codex history prefix")
                return
        if limit:
            raise ValueError("Incomplete Codex history prefix")


def codex_progress(home, thread):
    goal, members = None, []
    if not thread:
        return {"goal": goal, "members": members}

    def read(name, sql):
        db = Path(home) / name
        _EXTRA_WATCH_PATHS.extend((db, str(db) + "-wal"))
        if not db.is_file():
            return []
        return metadata_rows(db, sql, (thread,))

    for objective, status, budget, used in read(
        "goals_1.sqlite",
        "SELECT objective,status,token_budget,tokens_used FROM thread_goals WHERE thread_id=?",
    ):
        goal = {
            "objective": short(objective, 800),
            "status": status,
            "tasks": [],
            "total": 0,
            "usage": f"{used:,} / {budget:,} tokens"
            if isinstance(budget, int) and isinstance(used, int)
            else "",
        }
    for nick, role, state in read(
        "state_5.sqlite",
        """SELECT t.agent_nickname,t.agent_role,e.status
            FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id
            WHERE e.parent_thread_id=? ORDER BY t.updated_at DESC LIMIT 48""",
    ):
        members.append(
            {
                "name": short(nick or role or "Subagent"),
                "detail": short(role),
                "status": state,
            }
        )
    return {"goal": goal, "members": members}


def codex_status(outcome, code, output):
    if outcome in ("cancelled", "interrupted") or (
        code == -1 and output == "command aborted by user"
    ):
        return "interrupted"
    if outcome == "declined":
        return "rejected"
    return "failed" if code not in (None, 0) or outcome == "failed" else "completed"


def codex_reply(text):
    wrapped = re.fullmatch(
        r"\s*<send_user_message_question_reply>\s*(\[.*\])\s*</send_user_message_question_reply>\s*",
        text,
        re.S,
    )
    if not wrapped:
        return {"text": text}
    try:
        replies = json.loads(wrapped[1])
        if not replies:
            return {"text": text}
        answers = []
        for reply in replies:
            key = json.loads(reply["questionItemId"])
            question, answer = reply["question"], reply["answer"]
            if (
                not isinstance(key, list)
                or len(key) != 3
                or key[0] != "request_user_input_async"
                or not isinstance(key[1], str)
                or type(key[2]) is not int
                or key[2] < 0
                or not isinstance(question, str)
                or not isinstance(answer, str)
            ):
                return {"text": text}
            answers.append((key[1], key[2], question, answer))
        return {
            "text": "\n\n".join(q + "\n" + a for _, _, q, a in answers),
            "_replies": answers,
        }
    except (ValueError, KeyError, TypeError, RecursionError):
        return {"text": text}


def visible_codex_turns(turns):
    # A rollback can remove a reply while retaining the original question.
    requests = {}
    visible = []
    for turn in turns:
        if "_replies" in turn:
            turn = turn.copy()
            adjacent = not turn.get("attachments") and not SEARCH
            for request, index, title, answer in turn.pop("_replies"):
                source, block = requests.get(request, (None, None))
                if not block or index >= len(block["questions"]) or not answer.strip():
                    adjacent = False
                    continue
                questions = block["questions"]
                question = questions[index]
                if question["text"] != title or question.get("answers"):
                    adjacent = False
                    continue
                if visible[-1]["id"] != source:
                    adjacent = False
                questions[index] = {**question, "answers": [answer]}
                block["pending"] = any(not q.get("answers") for q in questions)
            if adjacent:
                continue
        elif turn.get("blocks"):
            if "_offsets" in turn:
                turn = turn.copy()
                del turn["_offsets"]
            blocks = turn["blocks"]
            for i, block in enumerate(blocks):
                if "_request" not in block:
                    continue
                if turn["blocks"] is blocks:
                    turn = {**turn, "blocks": blocks.copy()}
                card = {**block, "questions": block["questions"].copy()}
                request = card.pop("_request")
                requests[request] = (turn["id"], card)
                turn["blocks"][i] = card
        visible.append(turn)
    return visible


def read_codex_output(path, position):
    if type(position) is not int or position < 0:
        raise AbortIncremental()
    try:
        with open(path, "rb") as log:
            log.seek(position)
            record = _json_row(log.readline())
    except (OSError, OverflowError) as exc:
        raise AbortIncremental() from exc
    payload = as_dict(record.get("payload"))
    if record.get("type") == "response_item" and payload.get("type") in (
        "function_call_output",
        "custom_tool_call_output",
    ):
        attach_result({}, payload.get("output"))
    if captured_output_page is None:
        raise AbortIncremental()


def _codex_step(o, state, model, context, finished, allow_rollback=True):
    ts = o.get("timestamp")
    t = o.get("type")
    p = as_dict(o.get("payload"))
    pt = p.get("type")
    if t == "event_msg" and pt in ("task_complete", "turn_complete", "turn_aborted"):
        if pt != "turn_aborted" and p.get("error"):
            completion_error(state.ensure_cur(model, ts), p["error"])
        duration = p.get("duration_ms")
        if (
            type(duration) is int
            and duration >= 0
            and (state.cur or pt == "turn_aborted")
        ):
            state.ensure_cur(model, ts)["durationMs"] = duration
    if t in ("shell", "shell_message"):
        cmd, output, code, outcome = o["shell"]
        state.add_user("!" + cmd)
        cur = state.ensure_cur(ts=ts)
        status = codex_status(outcome, code, output)
        if status == "interrupted":
            cur["shellAborted"] = o["shellTurn"]
        shell_result(
            cur,
            output,
            status,
            code,
            truncated=isinstance(output, str)
            and (
                "\n... command output truncated for persistence ...\n" in output
                or (
                    t == "shell_message"
                    and output.startswith("Warning: truncated output ")
                )
            ),
        )
    elif t == "visible_user":
        if o["text"] or o["attachments"]:
            state.add_user(
                **codex_reply(o["text"]), attachments=o["attachments"], timestamp=ts
            )
    elif t == "turn_context" and p.get("model"):
        model = p["model"]
    elif t == "event_msg" and pt == "thread_rolled_back":
        if not allow_rollback:
            raise AbortIncremental()
        count = p.get("num_turns")
        if type(count) is int and count > 0:
            users = [i for i, row in enumerate(state.turns) if row["role"] == "user"]
            if users:
                del state.turns[users[-min(count, len(users))] :]
                state.total_turns = len(state.turns)
                state.first_user = next(
                    (row for row in state.turns if row["role"] == "user"), None
                )
                state.cur = None
                state.pending.clear()
                state.pending_older.clear()
                finished.clear()
                context = None
    elif (
        t == "event_msg"
        and pt == "model_reroute"
        and isinstance(p.get("to_model"), str)
    ):
        model = p["to_model"]
        state.ensure_cur(model, ts)
    elif t == "event_msg" and pt == "error":
        completion_error(state.ensure_cur(model, ts), p)
    elif t == "event_msg" and pt in ("turn_aborted", "context_compacted"):
        cur = state.ensure_cur(model, ts)
        if (
            pt == "turn_aborted"
            and p.get("turn_id")
            and cur.get("shellAborted") == p["turn_id"]
        ):
            return model, context
        notice(
            cur,
            "Turn interrupted" if pt == "turn_aborted" else "Context compacted",
            p.get("message"),
        )
    elif (
        t == "event_msg" and pt == "item_completed" and isinstance(p.get("item"), dict)
    ):
        native = p["item"]
        call_id = native.get("id")
        if native.get("type") not in (
            "CommandExecution",
            "FileChange",
        ) or not isinstance(call_id, str):
            return model, context
        cur = state.ensure_cur(model, ts)
        item = state.get_pending(call_id)
        if native["type"] == "CommandExecution":
            command = native.get("command") or []
            if isinstance(command, list) and all(isinstance(s, str) for s in command):
                command = " ".join(command)
            if item is None:
                item = record_call(
                    cur, state.pending, call_id, "exec_command", {"cmd": command}
                )
            output = native.get("aggregated_output")
        else:
            if item is None:
                changes = native.get("changes")
                files = list(changes) if isinstance(changes, (dict, list)) else []
                item = record_call(
                    cur, state.pending, call_id, "apply_patch", {"files": files}
                )
                item["category"] = "edit"
            output = "\n".join(
                v
                for v in (native.get("stdout"), native.get("stderr"))
                if isinstance(v, str) and v
            )
        status = codex_status(native.get("status"), native.get("exit_code"), output)
        attach_result(item, output, status)
        finished.add(call_id)
    elif t == "event_msg" and pt == "token_count":
        usage = as_dict(as_dict(p.get("info")).get("total_token_usage"))
        tokens = usage.get("total_tokens")
        if type(tokens) is int and tokens > 0:
            context = f"{tokens // 1000}K tokens total"
    elif t == "response_item":
        call_id = as_text(p.get("call_id"))
        if pt == "message" and p.get("role") == "assistant":
            cur = state.ensure_cur(model, ts)
            for block in object_rows(p.get("content")):
                if block.get("type") in ("output_text", "text"):
                    append_prose(cur, block)
        elif pt in ("custom_tool_call", "function_call", "web_search_call"):
            cur = state.ensure_cur(model, ts)
            arg = p.get("input") or p.get("arguments") or p.get("action")
            if call_id in finished:
                # Completion can precede the raw call; retain its outcome
                # while enriching the existing item with the requested patch.
                item = state.get_pending(call_id)
                if item is None:
                    raise AbortIncremental()
                item.update(tool_activity(p.get("name", pt), arg))
            else:
                record_call(cur, state.pending, call_id, p.get("name", pt), arg)
        elif pt in ("function_call_output", "custom_tool_call_output"):
            if call_id not in finished:
                item = state.get_pending(call_id)
                if item:
                    output = p.get("output")
                    name = item["title"].partition(" ")[0]
                    failed = output in (
                        f"unsupported custom tool call: {name}",
                        f"{name} is unavailable in Default mode",
                    )
                    attach_result(item, output, "failed" if failed else "returned")
                    ref = item.get("result", {}).get("ref")
                    if ref and state.cur and "_offset" in o:
                        state.cur.setdefault("_offsets", {})[ref] = o["_offset"]
        elif pt == "reasoning":
            cur = state.ensure_cur(model, ts)
            summary = "\n".join(
                filter(None, text_blocks(p.get("summary"), None))
            ).strip()
            if summary:
                cur["raw_blocks"].append(thought(summary))
    return model, context


def codex_rollouts(base, owned):
    import glob

    pattern = join(base, "*/*/*/rollout-")
    if not owned:
        return glob.glob(pattern + "*.jsonl") + glob.glob(pattern + "*.jsonl.zst")

    # A rewind keeps the writer lock but changes the thread's current rollout.
    files = []
    db = Path(base).parent / "state_5.sqlite"
    for uid in owned:
        rows = metadata_rows(db, "SELECT rollout_path FROM threads WHERE id=?", (uid,))
        path = rows[0][0] if rows else None
        if (
            isinstance(path, str)
            and codex_thread_id(path) == uid.lower()
            and isfile(path)
        ):
            files.append(path)
            continue
        for tail in ("", "_*"):
            stem = pattern + "*-" + uid + tail + ".jsonl"
            files.extend(glob.glob(stem) or glob.glob(stem + ".zst"))
    return files


def run_codex():
    base = join(codex_home(), "sessions")
    # A new CLI may hold its writer lock before its first rollout is written.
    # In that interval a more recently modified sibling transcript belongs to another tab.
    owned, open_files = set(), set()
    if PID:
        fd_dir = f"/proc/{PID}/fd"
        try:
            fd_names = os.listdir(fd_dir)
        except OSError:
            fd_names = []
        for name in fd_names:
            try:
                target = os.readlink(join(fd_dir, name))
            except OSError:
                continue
            lock = re.fullmatch(
                r"(.+)/thread-writer-locks/([a-fA-F0-9-]{36})\.lock", target
            )
            if lock:
                owned.add(lock.group(2))
                base = join(lock.group(1), "sessions")
            else:
                rollout = re.search(
                    r"/rollout-[^/]+-([a-fA-F0-9-]{36})(?:_[a-fA-F0-9-]{36})?\.jsonl$",
                    target,
                )
                if rollout and isfile(target):
                    owned.add(rollout.group(1))
                    open_files.add(target)

    path = None
    cands = None
    if PID and not SEL_ID and not RESET_AT and PREV_PATH and isfile(PREV_PATH):
        prev_tid = codex_thread_id(PREV_PATH)
        if (open_files == {PREV_PATH}) or (
            not open_files and len(owned) == 1 and prev_tid in owned
        ):
            path = PREV_PATH

    if not path:
        files = open_files or codex_rollouts(base, owned)
        modified = {}
        for candidate in files:
            try:
                mtime = getmtime(candidate)
            except OSError:
                continue
            if not RESET_AT or after_reset(basename(candidate), mtime * 1000):
                modified[candidate] = mtime
        all_p = sorted(modified, key=modified.__getitem__, reverse=True)
        if not all_p:
            return no_session("no codex sessions")

        matched = []
        unreadable = {}
        recent = all_p[:40]
        if LAUNCH_ID and not RESET_AT and not owned:
            recent.extend(p for p in all_p[40:] if codex_thread_id(p) == LAUNCH_ID)
        for p in recent:
            filename = basename(p)
            launch = (
                not RESET_AT and LAUNCH_ID and codex_thread_id(filename) == LAUNCH_ID
            )
            direct = (
                owned
                or filename == SEL_ID
                or launch
                or (
                    not RESET_AT
                    and (
                        p == PREV_PATH
                        or filename in (PREV_SID, REQ.get("lastResolvedSession"))
                    )
                )
            )
            stale = not direct and predates_launch(modified[p])
            if p.endswith(".zst") and stale and not FPS:
                continue
            try:
                with codex_stream(p) as f:
                    first = json.loads(f.readline())
                if RESET_AT:
                    started = first.get("timestamp") or first.get("payload", {}).get(
                        "timestamp"
                    )
                    if started:
                        started_ms = iso_millis(started)
                        if started_ms < RESET_AT:
                            continue
                meta = first.get("payload", {})
                if (
                    isinstance(meta.get("source"), dict)
                    and "subagent" in meta["source"]
                ) or meta.get("thread_source") in ("subagent", "tui_side_chat"):
                    continue
                scwd = meta.get("cwd")
                exact_launch = (
                    LAUNCH_ID
                    and not RESET_AT
                    and meta.get("id", meta.get("session_id")) == LAUNCH_ID
                    and codex_thread_id(p) == LAUNCH_ID
                )
                if (
                    owned
                    or exact_launch
                    or not CWD
                    or (scwd and normcase(normpath(scwd)) == normcase(CWD))
                ):
                    matched.append(p)
            except OSError as error:
                if p.endswith(".zst") and not stale:
                    if filename == SEL_ID or (
                        launch and not owned and not FPS and not SEL_ID
                    ):
                        return {"ok": False, "error": str(error)}
                    if not SEL_ID and (not LAUNCH_ID or RESET_AT or FPS or direct):
                        unreadable[p] = str(error)
                continue
            except (ValueError, TypeError, AttributeError):
                continue
        paths = matched
        if not paths:
            # A failed decoder cannot expose the cwd from the rollout header.
            folders = codex_archive_cwds(base, unreadable) if not owned else {}
            for candidate, error in unreadable.items():
                folder = folders.get(codex_thread_id(candidate))
                if folder and normcase(normpath(folder)) != normcase(CWD):
                    continue
                return {"ok": False, "error": error}
            return no_session("no codex sessions")
        cands = [
            {
                "id": basename(p),
                "title": basename(p)[-18:-6],
                "updated": int(modified[p]),
            }
            for p in paths[:8]
        ]
        if SEL_ID:
            path = next((p for p in paths if basename(p) == SEL_ID), None)
        elif owned:
            path = pick_by_fingerprint(paths, require_match=len(paths) > 1)
        else:
            path = launch_match(
                paths,
                codex_thread_id,
                require_match=len(paths) > 1,
            )
        if not path or (not owned and is_fresh_stale(modified[path], path)):
            return no_session("no active codex session")

    sid = basename(path)
    segments = codex_input_segments(base, path)
    if segments is None:
        return no_session("codex rewind history unavailable")
    st = os.stat(path)
    rev = hashlib.sha256(
        json.dumps(
            [(history_revision(p, st if p == path else None), n) for p, n in segments]
        ).encode()
    ).hexdigest()
    progress = codex_progress(dirname(base), codex_thread_id(sid))
    if PREV_REV == rev:
        return unchanged(rev, sid, path, progress=progress)

    if cands is None:
        cands = [{"id": sid, "title": sid[-18:-6], "updated": int(st.st_mtime)}]

    single_plain = (
        len(segments) == 1 and segments[0][1] is None and not path.endswith(".zst")
    )
    prev_ckpt, cpath = _load_ckpt("codex", path, st) if single_plain else (None, None)

    for use_ckpt in (prev_ckpt, None) if prev_ckpt else (None,):
        try:
            if single_plain:
                state = TurnState(use_ckpt)
                saved = use_ckpt or {}
                model, context = saved.get("model"), saved.get("context")
                finished = set(saved.get("finished") or [])
                offset = saved.get("offset", 0)
                lines, new_offset, tail_hex = _read_jsonl(path, offset, st.st_size)
                snapshot = ckpt_meta = None
                pending = False

                for row, tail in codex_records(
                    lines, offset, index_outputs=bool(cpath and not DETAIL_PAGE)
                ):
                    if tail is not None:
                        pending = True
                        if tail and cpath and not DETAIL_PAGE:
                            snapshot = state.snapshot_for_ckpt(freeze=True)
                            ckpt_meta = _checkpoint(
                                tail,
                                _tail_hex(path, tail),
                                model,
                                context=context,
                                finished=list(finished),
                            )
                    model, context = _codex_step(
                        row,
                        state,
                        model,
                        context,
                        finished,
                        allow_rollback=use_ckpt is None,
                    )
                if not pending and cpath and new_offset > 0:
                    ckpt_meta = _checkpoint(
                        new_offset,
                        tail_hex,
                        model,
                        context=context,
                        finished=list(finished),
                    )
                page = _finish_page_and_ckpt(
                    state, path, st, rev, sid, prev_ckpt, cpath, ckpt_meta, snapshot
                )
            else:
                import itertools

                state = TurnState()
                model = context = None
                finished = set()
                for o, _ in codex_records(
                    itertools.chain.from_iterable(
                        codex_lines(p, n) for p, n in segments
                    )
                ):
                    model, context = _codex_step(
                        o, state, model, context, finished, allow_rollback=True
                    )
                page = _finish_page_and_ckpt(state, path, st, rev, sid, None, None)

            return transcript(
                sid,
                path,
                rev,
                page,
                cands,
                progress=progress,
                title=state.title(sid[:12]),
                model=model,
                context=context,
            )
        except AbortIncremental:
            continue


def opencode_user(mid, ts, data, parts, v2, kind):
    if kind == "shell":
        command = data.get("command")
        if not isinstance(command, str) or not command.strip():
            return None
        text, files = "$ " + command, []
    elif v2:
        text = as_text(data.get("text"))
        files = as_list(data.get("files"))
    else:
        visible = [p for p in parts if not p.get("synthetic") and not p.get("ignored")]
        text = "\n".join(text_blocks(visible))
        files = [p for p in visible if p.get("type") == "file"]
    if text.strip() or files:
        return {
            "id": "u-" + mid,
            "role": "user",
            "text": text.strip(),
            "attachments": len(files),
            "timestamp": ts,
        }


def opencode_shell(mid, ts, data):
    end = as_dict(data.get("time")).get("completed")
    shell = ensure_assistant(None, native_id=mid)
    if type(end) is int and end >= ts:
        shell.update(timestamp=end, durationMs=end - ts)
    code = data.get("exit")
    status = {
        "running": "running",
        "killed": "interrupted",
        "exited": "completed" if code == 0 else "failed",
        "failed": "failed",
    }.get(data.get("status"), "returned")
    output = as_dict(data.get("output"))
    shell_result(
        shell,
        output.get("output"),
        status,
        code,
        truncated=output.get("truncated") is True,
    )
    return shell


def run_opencode():
    import sqlite3

    data_home = profile_setting("XDG_DATA_HOME") or join(
        profile_home(), ".local", "share"
    )
    database = profile_setting("OPENCODE_DB") or "opencode.db"
    db = join(data_home, "opencode", database)
    if database == ":memory:" or not isfile(db):
        return no_session("no on-disk opencode session")
    # Stamp before starting the snapshot: a write racing the read causes a refresh next poll.
    _EXTRA_WATCH_PATHS.append(db + "-wal")
    stamp = history_revision(db) + ":" + _watch_sig([db + "-wal"])
    with closing(
        sqlite3.connect(Path(db).resolve().as_uri() + "?mode=ro", uri=True)
    ) as con:
        con.row_factory = sqlite3.Row
        return opencode_session(con, db, stamp)


def opencode_interrupted(error):
    return isinstance(error, dict) and (
        error.get("type") == "aborted" or error.get("name") == "MessageAbortedError"
    )


def opencode_session(con, db, stamp):
    import ntpath

    con.execute("PRAGMA busy_timeout=500")
    con.execute("BEGIN")
    tables = {
        r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    sessions = []
    launch_session = REQ.get("openCodeLaunchSession") if not RESET_AT else None
    directory = "rtrim(directory, '/')=rtrim(?, '/') AND directory<>''"
    if ntpath.splitdrive(CWD)[0]:
        # OpenCode stores Windows directories with slashes. SQLite NOCASE only folds ASCII.
        def winpath(path):
            if isinstance(path, str) and path:
                return ntpath.normcase(ntpath.normpath(path))
            return None

        con.create_function("winpath", 1, winpath, deterministic=True)
        directory = "winpath(directory)=winpath(?)"

    for table, required in (
        ("session_v2", {"session_v2", "session_message"}),
        ("session", {"session", "message", "part"}),
    ):
        if not required <= tables:
            continue
        columns = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        optional = ", ".join(
            k if k in columns else f"NULL AS {k}"
            for k in ("model", "tokens_input", "cost", "revert")
        )
        conditions, args = [], []
        if table == "session" and {"session_v2", "session_message"} <= tables:
            # A migrated session may still have a legacy copy from before an undo.
            conditions.append(
                "NOT EXISTS (SELECT 1 FROM session_v2 WHERE session_v2.id=session.id)"
            )
        if CWD:
            conditions.append(directory)
            args.append(CWD)
        if SEL_ID:
            conditions.append("id=?")
            args.append(SEL_ID)
        else:
            if "parent_id" in columns:
                conditions.append("(parent_id IS NULL OR id=?)")
                args.append(launch_session)
            if "time_archived" in columns:
                conditions.append("time_archived IS NULL")
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        query = f"SELECT id, title, time_updated, {optional} FROM {table}" + where
        sessions.extend(
            (table == "session_v2", r)
            for r in con.execute(query, args)
            if after_reset(r["id"], r["time_updated"] or 0)
        )
    sessions.sort(key=lambda s: s[1]["time_updated"] or 0, reverse=True)
    if not sessions:
        return no_session("no opencode sessions")

    def visible_history(candidate):
        v2, row = candidate
        sid = row["id"]
        if row["revert"]:
            mid = _json_row(row["revert"]).get("messageID")
            if isinstance(mid, str) and mid:
                # Staging /undo leaves the messages on disk for /redo. Look up
                # the actual position: native IDs or equal timestamps alone do
                # not define the display order.
                table, order = (
                    ("session_message", "seq") if v2 else ("message", "time_created,id")
                )
                boundary = con.execute(
                    f"SELECT {order} FROM {table} WHERE session_id=? AND id=?",
                    (sid, mid),
                ).fetchone()
                if boundary is not None:
                    return (
                        "session_id=? AND seq < ?"
                        if v2
                        else "session_id=? AND (time_created,id) < (?,?)",
                        (sid, *boundary),
                    )
        return "session_id=?", (sid,)

    def rows(candidate, descending, users_only=False):
        use_v2, session = candidate
        sid = session["id"]
        visible, visible_params = visible_history(candidate)
        direction = "DESC" if descending else "ASC"
        start = ""
        params = list(visible_params)
        if OUTPUT_PAGE:
            mid = str(OUTPUT_PAGE.get("messageId", ""))[2:]
            if use_v2:
                start = " AND seq >= (SELECT seq FROM session_message WHERE session_id=? AND id=?)"
            else:
                start = " AND (time_created,id) >= (SELECT time_created,id FROM message WHERE session_id=? AND id=?)"
            params.extend((sid, mid))
        if use_v2:
            types = (
                "('user','shell')"
                if users_only
                else "('user','assistant','compaction','shell')"
            )
            sql = f"SELECT id, type, time_created, data FROM session_message WHERE {visible} AND type IN {types}{start} ORDER BY seq {direction}"
        else:
            sql = f"SELECT id, time_created, data FROM message WHERE {visible}{start} ORDER BY time_created {direction}, id {direction}"
        for row in con.execute(sql, params):
            data = _json_row(row["data"])
            if not isinstance(row["id"], str):
                continue
            kind = row["type"] if use_v2 else data.get("role")
            if users_only and kind not in ("user", "shell"):
                continue
            if use_v2:
                parts = list(object_rows(data.get("content")))
                if kind == "assistant" and "session_part" in tables:
                    stored = con.execute(
                        "SELECT data FROM session_part WHERE message_id=? AND session_id=? ORDER BY ordinal",
                        (row["id"], sid),
                    )
                    # Current OpenCode writes streaming blocks separately. Older
                    # messages can still contain the entire ordered content inline.
                    parts = [part for p in stored if (part := _json_row(p[0]))] or parts
            else:
                parts = [
                    part
                    for p in con.execute(
                        "SELECT data FROM part WHERE message_id=? ORDER BY time_created, id",
                        (row["id"],),
                    )
                    if (part := _json_row(p[0]))
                ]
            user = (
                opencode_user(row["id"], row["time_created"], data, parts, use_v2, kind)
                if kind == "user" or (use_v2 and kind == "shell")
                else None
            )
            yield row["id"], row["time_created"], kind, data, parts, user

    def plain(text):
        # The screen shows Markdown rendered and wrapped; the database keeps it raw.
        return re.sub(r"[\W_]+", "", text).lower()

    plain_fps = [p for p in map(plain, FPS) if len(p) >= 8]

    def score(candidate):
        if not plain_fps:
            return 0
        v2, row = candidate
        where, args = visible_history(candidate)
        if v2:
            query = f"SELECT data FROM session_message WHERE {where} ORDER BY seq DESC LIMIT 6"
        else:
            query = f"""SELECT data FROM part WHERE message_id IN
                (SELECT id FROM message WHERE {where} ORDER BY time_created DESC, id DESC LIMIT 6)
                ORDER BY time_created DESC, id DESC LIMIT 24"""
        text = "\n".join(r[0] for r in con.execute(query, args))
        if v2 and "session_part" in tables:
            recent_parts = con.execute(
                f"""SELECT p.data FROM session_part AS p JOIN
                (SELECT id, seq FROM session_message WHERE {where} ORDER BY seq DESC LIMIT 6) AS m
                ON p.message_id=m.id WHERE p.session_id=? ORDER BY m.seq DESC, p.ordinal DESC LIMIT 24""",
                (*args, row["id"]),
            )
            text += "\n" + "\n".join(p[0] for p in recent_parts)
        flat = plain(text)
        return sum(fp in flat for fp in plain_fps)

    title_hint = REQ.get("openCodeTitle")
    scrolled = REQ.get("openCodeHistory")

    def matching_titles(pool):
        if not title_hint:
            return []
        prefix = title_hint.removesuffix("…")
        return [
            s
            for s in pool
            if s[1]["title"] == title_hint
            or (
                prefix
                and title_hint != prefix
                and (s[1]["title"] or "").startswith(prefix)
            )
        ]

    if len(sessions) == 1 and (
        not launch_session or sessions[0][1]["id"] == launch_session
    ):
        chosen = sessions[0]
    elif scrolled is not None and not OUTPUT_PAGE:
        # These are older turns. The last question and reply of a different
        # session can match the visible rows better than this one's tail.
        named = matching_titles(sessions)
        questions = ["".join(q.split()) for q in reversed(scrolled)]

        def shows_questions(candidate):
            prompts = (
                "".join(user["text"].split())
                for *_, user in rows(candidate, True, True)
                if user
            )
            return all(q in prompts for q in questions)

        matches = (
            [s for s in named or sessions if shows_questions(s)] if questions else named
        )
        if len(matches) != 1:
            return no_session("no unique scrolled opencode session", ambiguous=True)
        chosen = matches[0]
    else:
        ranked = [(score(s), s) for s in sessions]
        best = max(n for n, _ in ranked)
        matched = (
            [s for n, s in ranked if n == best]
            if best
            else [s for s in sessions if not FPS and s[1]["id"] == launch_session]
        )
        streaming = REQ.get("openCodeStreaming")
        if (streaming or len(matched) != 1) and HINT and not OUTPUT_PAGE:
            # Narrow terminals wrap a single prompt across multiple boxed lines.
            question = "".join(REQ["conversationHint"].split())

            def matches_question(candidate):
                user = next(
                    (entry[-1] for entry in rows(candidate, True, True) if entry[-1]),
                    None,
                )
                return user and "".join(user["text"].split()) == question

            # Streaming parts may still be empty while another log already contains the visible text.
            pool = sessions if streaming else matched or sessions
            matched = [s for s in pool if matches_question(s)]
        ending = REQ.get("openCodeEnd")
        if (
            (len(matched) > 1 or (not matched and not HINT))
            and isinstance(ending, dict)
            and not OUTPUT_PAGE
        ):
            tail = plain(ending.get("tail") or "")

            def matches_end(candidate):
                reply = next(rows(candidate, True), None)
                if not reply or reply[2] != "assistant":
                    return False
                _, _, _, meta, parts, _ = reply
                if opencode_interrupted(meta.get("error")) != ending.get("interrupted"):
                    return False
                last = next(
                    (
                        part["text"]
                        for part in reversed(parts)
                        if part.get("type") == "text"
                        and isinstance(part.get("text"), str)
                        and part["text"].strip()
                        and not part.get("ignored")
                        and not part.get("synthetic")
                    ),
                    "",
                )
                return plain(last).endswith(tail)

            if len(tail) >= 8:
                matched = [s for s in matched or sessions if matches_end(s)]
        if title_hint and (len(matched) > 1 or (not matched and not FPS and not HINT)):
            by_title = matching_titles(matched or sessions)
            if by_title:
                matched = by_title
        if len(matched) != 1:
            return no_session(
                "no matching opencode session", ambiguous=len(matched) > 1
            )
        chosen = matched[0]

    use_v2, session = chosen
    sid, title = session["id"], session["title"]
    if (
        CREATED_MS
        and not IS_RESUMED
        and sid != launch_session
        and not scrolled
        and (session["time_updated"] or 0) < int(CREATED_MS) - 5000
        and not score(chosen)
    ):
        return no_session("stale opencode session")
    rev = f"{sid}:{use_v2}:{stamp}"
    if PREV_REV == rev:
        return unchanged(rev, sid, db)
    cands = [
        {
            "id": r["id"],
            "title": r["title"] or r["id"][:12],
            "updated": int((r["time_updated"] or 0) / 1000),
        }
        for _, r in sessions[:8]
    ]
    model, provider = None, None
    raw = session["model"]
    if raw:
        try:
            obj = json.loads(raw)
        except (ValueError, TypeError):
            obj = raw
        if isinstance(obj, dict):
            model, provider = obj.get("id") or obj.get("modelID"), obj.get("providerID")
            if model and obj.get("variant"):
                model += " • " + obj["variant"]
        elif isinstance(obj, str):
            model = obj
    cost, tin = session["cost"], session["tokens_input"]
    context = ("$" + f"{cost:.3f}") if cost else (f"{tin // 1000}K in" if tin else None)

    # Walk back to a *displayed* user boundary. A single turn can contain any
    # number of tool steps, and synthetic messages must not consume page slots.
    recent = []
    users = 0
    for entry in rows(chosen, not OUTPUT_PAGE):
        if OUTPUT_PAGE and entry[-1] and (recent or entry[2] != "shell"):
            break
        recent.append(entry)
        if entry[-1]:
            users += 1
            if users > MAX_TURNS and not SEARCH:
                break
    turns, cur = [], None
    for mid, ts, kind, data, parts, user in recent if OUTPUT_PAGE else reversed(recent):
        if user:
            finalize_assistant(turns, cur)
            turns.append(user)
            if kind == "shell":
                finalize_assistant(turns, opencode_shell(mid, ts, data))
            cur = None
            continue
        compact = kind == "compaction" or any(
            p.get("type") == "compaction" for p in parts
        )
        if kind != "assistant" and not compact:
            continue
        if data.get("summary") is True:
            continue
        native_model = data.get("model")
        mid_model = (
            native_model.get("id")
            if isinstance(native_model, dict)
            else data.get("modelID")
        )
        completed = as_dict(data.get("time")).get("completed")
        if isinstance(completed, (float, int)) and completed >= ts:
            ts = completed
        cur = ensure_assistant(cur, mid_model or model, ts)
        cur.setdefault("id", "a-" + mid)
        if compact:
            notice(
                cur,
                "Context compacted"
                if data.get("status") != "failed"
                else "Compaction failed",
                data.get("summary"),
                failed=data.get("status") == "failed",
            )
            continue
        for b in parts:
            if b.get("ignored") or b.get("synthetic"):
                continue
            if b.get("type") == "tool":
                cur["raw_blocks"].append(opencode_activity(b))
            else:
                append_prose(cur, b)
        err = data.get("error")
        if opencode_interrupted(err):
            notice(cur, "Turn interrupted")
        elif isinstance(err, dict):
            completion_error(cur, err.get("message") or err.get("data"))
    finalize_assistant(turns, cur)
    first = (
        next((entry[-1] for entry in rows(chosen, False, True) if entry[-1]), None)
        if users > MAX_TURNS and not SEARCH
        else None
    )
    return {
        "ok": True,
        "unchanged": False,
        "agent": "opencode",
        **session_info(sid, db),
        "title": title
        or next((t["text"][:64] for t in turns if t["role"] == "user"), None),
        "model": model,
        "provider": provider,
        "context": context,
        "rev": rev,
        "candidates": cands,
        **history_page(turns, first),
    }


DISPATCH = {
    "antigravity": run_antigravity,
    "claude": run_claude,
    "codex": run_codex,
    "copilot": run_copilot,
    "grok": run_grok,
    "pi": run_pi,
    "opencode": run_opencode,
}


def emit(value):
    text = _json_text(value)
    if REQ.get("pageReply") and len(text) > REPLY_PAGE // 4:
        data = text.encode("utf8")
        if len(data) > REPLY_PAGE:
            root = _state_dir()
            _sweep_transfers(root)
            fd, path = tempfile.mkstemp(prefix="reply-", suffix=".part", dir=root)
            try:
                with os.fdopen(fd, "w+b") as stream:
                    messages = value.get("messages")
                    if messages:
                        # The UI cannot hold the joined snapshot and all parsed turns at once.
                        header = {**value, "messages": len(messages)}
                        stream.write(
                            b"\x1e" + _json_text(header).encode("utf8") + b"\n"
                        )
                        for message in messages:
                            stream.write(_json_text(message).encode("utf8") + b"\n")
                    else:
                        stream.write(data)
                    stream.seek(0)
                    first = stream.read(REPLY_PAGE + 1)
                _write_reply_page(basename(path), 0, first)
                if len(first) <= REPLY_PAGE:
                    os.unlink(path)
            except BaseException:
                os.unlink(path)
                raise
            return
    print(text)


try:
    fn = DISPATCH.get(AGENT)
    if not fn:
        emit({"ok": False, "error": f"unsupported agent: {AGENT}"})
    else:
        result: dict = fn()
        if DETAIL_PAGE:
            key = "activityPage" if ACTIVITY_PAGE else "outputPage"
            page = (
                result.get(key)
                if result.get("sessionId") == DETAIL_PAGE.get("sessionId")
                else None
            )
            result = (
                {"ok": True, "sessionId": result["sessionId"], key: page}
                if page
                else {
                    "ok": False,
                    "error": "This saved output changed or is unavailable.",
                }
            )
        elif (
            result.get("ok")
            and (not result.get("unchanged") or REQ.get("verifyProject"))
            and not SEARCH
            and os.path.isabs(CWD)
        ):
            # Resolve this on the provider's machine. Linked and nested Git
            # worktrees each have their own .git entry, including gitfiles.
            with suppress(OSError):
                if os.path.exists(CWD):
                    result["worktreeRoot"] = normcase(worktree_root(CWD))
        if (
            WATCH_SIG is not None
            and result.get("ok")
            and not DETAIL_PAGE
            and not SEARCH
        ):
            paths = _WATCH_PATHS
            if AGENT in ("codex", "pi", "opencode") and result.get("sessionPath"):
                paths = [result["sessionPath"], result["sessionDir"]]
                paths.extend(os.path.abspath(p) for p in _EXTRA_WATCH_PATHS)
                paths = list(dict.fromkeys(paths))[:_WATCH_LIMIT]
            # A newly discovered file has no pre-read signature. Read again before waiting on it.
            result["watchSig"] = WATCH_SIG if paths == _WATCH_PATHS else None
            result["watchPaths"] = paths
            result["stateDir"] = join(
                os.path.expanduser("~"), ".herdr-agent-chat-state"
            )
        emit(result)
except Exception as e:
    emit({"ok": False, "error": str(e)})
