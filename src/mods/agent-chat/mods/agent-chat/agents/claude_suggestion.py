import json
import os
import re
import shutil
import subprocess
import sys
import threading

CURSOR = re.compile(rb"\x1b\[(\d+);(\d+)H\x1b\[0m")


def suggestion(paint):
    # hc paints history first, homes the cursor, then restores the screen cursor.
    grid = paint.rsplit(b"\x1b[H", 1)[-1]
    cursor = CURSOR.search(grid)
    if not cursor or cursor[2] != b"3":
        return None
    rows = grid[: cursor.start()].decode("utf-8").split("\r\n")
    index = int(cursor[1]) - 1
    if not 0 < index < len(rows) - 1:
        return None
    rule = r"(?:\x1b\[[0-9;]*m)*─{6,}\x1b\[0m"
    if not all(re.fullmatch(rule, rows[i]) for i in (index - 1, index + 1)):
        return None
    match = re.fullmatch(r"❯\xa0\x1b\[0m\x1b\[2m([^\x00-\x1f]+)\x1b\[0m", rows[index])
    return match[1] if match else None


def observe(terminal):
    hc = (
        shutil.which("hc")
        or shutil.which("herdr-core")
        or os.path.expanduser("~/.local/bin/hc")
    )
    with subprocess.Popen(
        [hc, "attach", "--observe", "--history", "0", terminal],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
    ) as proc:
        assert proc.stdout is not None
        timer = threading.Timer(1.5, proc.kill)
        timer.start()
        try:
            paint = bytearray()
            while len(paint) < 1024 * 1024:
                chunk = os.read(proc.stdout.fileno(), 65536)
                if not chunk:
                    break
                paint.extend(chunk)
                if CURSOR.search(paint, max(0, len(paint) - len(chunk) - 32)):
                    return suggestion(paint)
        finally:
            timer.cancel()
            proc.kill()


if __name__ == "__main__":
    print(json.dumps(observe(sys.argv[1])))
