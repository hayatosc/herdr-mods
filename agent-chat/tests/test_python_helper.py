"""Exercise the actual Python upload and verified execution programs."""
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


MODULE = (Path(__file__).resolve().parents[1] / "mods/agent-chat/agents/python-helper.js").read_text("utf8")


def embedded(name):
    start = MODULE.index("String.raw`", MODULE.index(f"const {name} =")) + len("String.raw`")
    return MODULE[start:MODULE.index("\n`;", start)]


CACHE = embedded("CACHE_PY") + "\n"
INSTALL = CACHE + embedded("INSTALL_PY")
RUN = CACHE + embedded("RUN_PY")


class HelperTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.key = "sessions-75-84abc"
        self.source = 'import json, sys\nprint(json.dumps(["日本語🌱", json.loads(sys.argv[1])]))\n'
        self.digest = hashlib.sha256(self.source.encode("utf8")).hexdigest()

    def invoke(self, program, op, *args, check=True):
        return subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-c", program, op, self.key, *args],
                              env={**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home)},
                              capture_output=True, text=True, encoding="utf8", check=check)

    def upload(self):
        token = json.loads(self.invoke(INSTALL, "begin").stdout)
        self.invoke(INSTALL, "append", token, json.dumps(self.source[:23]))
        self.invoke(INSTALL, "append", token, json.dumps(self.source[23:]))
        expected = {"source": self.source, "digest": self.digest}
        self.assertEqual(json.loads(self.invoke(INSTALL, "inspect-upload", token).stdout), expected)
        return token

    def test_simultaneous_uploads_publish_only_complete_private_files(self):
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            uploads = list(pool.map(lambda _: self.upload(), range(2)))
            self.assertNotEqual(*uploads)
            self.assertIsNone(json.loads(self.invoke(INSTALL, "inspect").stdout))
            list(pool.map(lambda token: self.invoke(INSTALL, "publish", token, self.digest), uploads))
        cache = self.home / ".herdr-agent-chat-cache"
        script = cache / (self.key + ".py")
        self.assertEqual([script], list(cache.iterdir()))
        if os.name == "posix":
            self.assertEqual(cache.stat().st_mode & 0o777, 0o700)
            self.assertEqual(script.stat().st_mode & 0o777, 0o600)
        result = self.invoke(RUN, "run", self.digest, json.dumps("literal\n--prompt"))
        self.assertEqual(json.loads(result.stdout), ["日本語🌱", "literal\n--prompt"])

    def test_interrupted_upload_leaves_previous_version_and_stale_cache_is_not_run(self):
        original = self.upload()
        self.invoke(INSTALL, "publish", original, self.digest)
        abandoned = json.loads(self.invoke(INSTALL, "begin").stdout)
        self.invoke(INSTALL, "append", abandoned, json.dumps("partial"))
        self.assertNotEqual(self.invoke(INSTALL, "publish", abandoned, self.digest, check=False).returncode, 0)
        self.invoke(INSTALL, "discard", abandoned)
        self.assertEqual(json.loads(self.invoke(INSTALL, "inspect").stdout)["digest"], self.digest)
        path = self.home / ".herdr-agent-chat-cache" / (self.key + ".py")
        path.write_text("# truncated during a cache restore", encoding="utf8")
        self.assertEqual(self.invoke(RUN, "run", self.digest, "null", check=False).returncode, 75)
        path.unlink()
        self.assertEqual(self.invoke(RUN, "run", self.digest, "null", check=False).returncode, 75)


if __name__ == "__main__":
    unittest.main()
