"""Manage and execute verified Agent Chat helpers on the terminal host."""

import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from pathlib import Path

root = Path.home() / ".herdr-agent-chat-cache"
root.mkdir(mode=0o700, exist_ok=True)


def validate(info, kind):
    if not kind(info.st_mode):
        raise ValueError("Unexpected helper cache entry")
    if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise PermissionError("Helper cache must be private to its owner")
    if getattr(info, "st_file_attributes", 0) & getattr(
        stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0
    ):
        raise ValueError("Helper cache cannot be a reparse point")


validate(root.lstat(), stat.S_ISDIR)

action, key, *args = sys.argv[1:]
if not re.fullmatch(r"[a-z]+-[0-9]+-[0-9a-f]+", key):
    raise ValueError("Invalid helper version")
script = root / (key + ".py")


def contents(path):
    # Nonblocking also lets us reject a non-regular cache entry without waiting.
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0)
    )
    validate(path.lstat(), stat.S_ISREG)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        validate(os.fstat(stream.fileno()), stat.S_ISREG)
        return stream.read()


def upload_file(token):
    if not re.fullmatch(re.escape(key) + r"-[a-zA-Z0-9_-]+\.part", token):
        raise ValueError("Invalid helper upload")
    return root / token


def describe(data, token=None):
    info = {"source": data.decode("utf8"), "digest": hashlib.sha256(data).hexdigest()}
    if token is not None:
        info["token"] = token
    print(json.dumps(info))


if action in ("run", "run-file"):
    try:
        data = contents(script)
    except FileNotFoundError:
        sys.exit(75)
    if hashlib.sha256(data).hexdigest() != args[0]:
        sys.exit(75)
    if action == "run-file":
        part = upload_file(args[1])
        request = contents(part).decode("utf8")
        part.unlink()
    else:
        request = args[1]
    sys.argv = [str(script), request]
    code = None
    if os.name == "posix":
        import importlib.util
        import marshal

        state = Path.home() / ".herdr-agent-chat-state"
        state.mkdir(mode=0o700, exist_ok=True)
        validate(state.lstat(), stat.S_ISDIR)
        tag = hashlib.sha256(
            (args[0] + ":" + sys.version + ":").encode() + importlib.util.MAGIC_NUMBER
        ).digest()
        bc = state / (key + ".bc")
        try:
            raw = contents(bc)
            if (
                len(raw) > 64
                and raw[:32] == tag
                and hashlib.sha256(tag + raw[64:]).digest() == raw[32:64]
            ):
                code = marshal.loads(raw[64:])
        except Exception:
            code = None
        if code is None:
            code = compile(data, str(script), "exec")
            body = marshal.dumps(code)
            fd, tmp = tempfile.mkstemp(prefix=key + "-", suffix=".bc.part", dir=state)
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(tag + hashlib.sha256(tag + body).digest() + body)
                os.replace(tmp, bc)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
    if code is None:
        code = compile(data, str(script), "exec")
    exec(code, {"__name__": "__main__", "__file__": str(script)})
else:
    if action == "inspect":
        try:
            describe(contents(script))
            sys.exit(0)
        except (FileNotFoundError, UnicodeDecodeError):
            if not args:
                print("null")
                sys.exit(0)
    if action in ("inspect", "begin"):
        fd, name = tempfile.mkstemp(prefix=key + "-", suffix=".part", dir=root)
        try:
            with os.fdopen(fd, "wb") as stream:
                if args:
                    stream.write(json.loads(args[1]).encode("utf8"))
            if args and args[0] == "complete":
                describe(contents(Path(name)), Path(name).name)
            else:
                print(json.dumps(Path(name).name))
        except BaseException:
            os.unlink(name)
            raise
    else:
        part = upload_file(args[0])
        if action in ("append", "inspect-upload"):
            if len(args) > 1:
                flags = (
                    os.O_WRONLY
                    | os.O_APPEND
                    | getattr(os, "O_NOFOLLOW", 0)
                    | getattr(os, "O_BINARY", 0)
                )
                validate(part.lstat(), stat.S_ISREG)
                with os.fdopen(os.open(part, flags), "ab") as stream:
                    validate(os.fstat(stream.fileno()), stat.S_ISREG)
                    stream.write(json.loads(args[1]).encode("utf8"))
            if action == "inspect-upload":
                describe(contents(part))
        elif action == "publish":
            if hashlib.sha256(contents(part)).hexdigest() != args[1]:
                raise ValueError("Helper upload changed")
            os.replace(part, script)
        elif action == "discard":
            try:
                part.unlink()
            except FileNotFoundError:
                pass
        else:
            raise ValueError("Unknown helper operation")
