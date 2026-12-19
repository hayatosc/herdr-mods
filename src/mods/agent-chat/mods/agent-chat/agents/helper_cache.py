"""Manage and execute verified Agent Chat helpers on the terminal host."""

import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from contextlib import contextmanager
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


@contextmanager
def cache_file(path, edit=False):
    # Nonblocking also lets us reject a non-regular cache entry without waiting.
    flags = (
        (os.O_RDWR if edit else os.O_RDONLY)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0)
    )
    before = path.lstat()
    validate(before, stat.S_ISREG)
    with os.fdopen(os.open(path, flags), "r+b" if edit else "rb") as stream:
        opened = os.fstat(stream.fileno())
        validate(opened, stat.S_ISREG)
        if not os.path.samestat(before, opened):
            raise ValueError("Helper cache entry changed")
        yield stream


def contents(path):
    with cache_file(path) as stream:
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


def fragment(value):
    if value.startswith("z"):
        import base64
        import zlib

        return zlib.decompress(base64.b64decode(value[1:], validate=True))
    return json.loads(value).encode("utf8")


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
                    stream.write(fragment(args[1]))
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
                with cache_file(part, edit=True) as stream:
                    if len(args) > 2:
                        stream.seek(int(args[2]))
                    else:
                        stream.seek(0, os.SEEK_END)
                    stream.write(fragment(args[1]))
            if action == "inspect-upload":
                describe(contents(part))
        elif action == "publish":
            if hashlib.sha256(contents(part)).hexdigest() != args[1]:
                raise ValueError("Helper upload changed")
            os.replace(part, script)
        elif action == "discard":
            part.unlink(missing_ok=True)
        else:
            raise ValueError("Unknown helper operation")
