"""Exercise the actual Python upload and verified execution programs."""

import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HELPER = (
    Path(__file__).resolve().parents[1] / "mods/agent-chat/agents/helper_cache.py"
).read_text("utf8")


class HelperTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.key = "sessions-75-84abc"
        self.source = 'import json, sys\nprint(json.dumps(["日本語🌱", json.loads(sys.argv[1])]))\n'
        self.digest = hashlib.sha256(self.source.encode("utf8")).hexdigest()

    def invoke(self, op, *args, check=True):
        return subprocess.run(
            [
                sys.executable,
                "-I",
                "-B",
                "-X",
                "utf8",
                "-c",
                HELPER,
                op,
                self.key,
                *args,
            ],
            env={**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home)},
            capture_output=True,
            text=True,
            encoding="utf8",
            check=check,
        )

    def upload(self):
        token = json.loads(self.invoke("begin").stdout)
        self.invoke("append", token, json.dumps(self.source[:23]))
        self.invoke("append", token, json.dumps(self.source[23:]))
        expected = {"source": self.source, "digest": self.digest}
        self.assertEqual(
            json.loads(self.invoke("inspect-upload", token).stdout), expected
        )
        return token

    def test_simultaneous_uploads_publish_only_complete_private_files(self):
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            uploads = list(pool.map(lambda _: self.upload(), range(2)))
            self.assertNotEqual(*uploads)
            self.assertIsNone(json.loads(self.invoke("inspect").stdout))
            list(
                pool.map(
                    lambda token: self.invoke("publish", token, self.digest), uploads
                )
            )
        cache = self.home / ".herdr-agent-chat-cache"
        script = cache / (self.key + ".py")
        self.assertEqual([script], list(cache.iterdir()))
        if os.name == "posix":
            self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
            self.assertEqual(script.stat().st_mode & 0o777, 0o600)
        result = self.invoke("run", self.digest, json.dumps("literal\n--prompt"))
        self.assertEqual(json.loads(result.stdout), ["日本語🌱", "literal\n--prompt"])

    def test_out_of_order_writes_use_utf8_byte_offsets(self):
        token = json.loads(self.invoke("begin").stdout)
        start = self.source.index("日")
        parts = [self.source[:start], "日本", "語🌱", self.source[start + 4 :]]
        offset = 0
        writes = []
        for part in parts:
            writes.append((token, json.dumps(part), str(offset)))
            offset += len(part.encode("utf8"))
        self.invoke("append", *writes[-1])
        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            list(pool.map(lambda args: self.invoke("append", *args), writes[-2::-1]))
        self.assertEqual(
            json.loads(self.invoke("inspect-upload", token).stdout),
            {"source": self.source, "digest": self.digest},
        )
        self.invoke("publish", token, self.digest)
        self.assertEqual(
            json.loads(self.invoke("inspect").stdout)["source"], self.source
        )

    def test_interrupted_upload_leaves_previous_version_and_stale_cache_is_not_run(
        self,
    ):
        original = self.upload()
        self.invoke("publish", original, self.digest)
        abandoned = json.loads(self.invoke("begin").stdout)
        self.invoke("append", abandoned, json.dumps("partial"))
        self.assertNotEqual(
            self.invoke("publish", abandoned, self.digest, check=False).returncode, 0
        )
        self.invoke("discard", abandoned)
        self.assertEqual(
            json.loads(self.invoke("inspect").stdout)["digest"], self.digest
        )
        path = self.home / ".herdr-agent-chat-cache" / (self.key + ".py")
        path.write_text("# truncated during a cache restore", encoding="utf8")
        self.assertEqual(
            self.invoke("run", self.digest, "null", check=False).returncode, 75
        )
        path.unlink()
        self.assertEqual(
            self.invoke("run", self.digest, "null", check=False).returncode, 75
        )


if __name__ == "__main__":
    unittest.main()
