"""Check the shipped extractor with a harness-specific configuration directory."""
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


module = (Path(__file__).resolve().parents[1] / "mods/agent-chat/slash/slash-discovery.js").read_text("utf8")
discovery = module.split("const DISCOVERY_PY = String.raw`", 1)[1].split("\n`;", 1)[0]


def installed_pi():
    binary = shutil.which("pi")
    if binary and Path(binary).resolve().stem != "mise":
        return binary
    # Resolve before isolating HOME so mise can still find its installation.
    manager = Path(binary).resolve() if binary else Path(shutil.which("mise") or Path.home() / ".local/bin/mise")
    if manager.is_file():
        result = subprocess.run([str(manager), "which", "pi"], capture_output=True, text=True)
        if result.returncode == 0:
            return result.stdout.strip()
    return None


pi_binary = installed_pi()


class DiscoveryTest(unittest.TestCase):
    def test_only_slash_invocable_skills_and_commands_are_offered(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for relative, content in {
                ".agents/skills/private/SKILL.md": "---\nname: private\n---\nA project skill.",
                ".agents/skills/hidden/SKILL.md": "---\nname: hidden\ndisable-slash-command: true\n---\nInternal.",
                ".gemini/antigravity-cli/builtin/skills/internal/SKILL.md": "---\nname: runtime-internal\n---\nInternal.",
                ".gemini/antigravity-cli/skills/private-global/SKILL.md": "---\nname: private-global\n---\nGlobal.",
                ".gemini/antigravity-cli/builtin/skills/antigravity_guide/SKILL.md": "---\nname: antigravity-guide\n---\nGuide.",
                ".agent/workflows/legacy.md": "---\ndescription: legacy workflow\n---\nLegacy.",
                ".opencode/commands/check.md": "---\ndescription: Check the fixture\n---\nCheck $ARGUMENTS",
            }.items():
                path = root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf8")
            for agent, expected in [("opencode", {"/check"}),
                                    ("antigravity", {"/private", "/private-global", "/antigravity-guide"})]:
                request = json.dumps({"agent": agent, "cwd": directory})
                env = {**os.environ, "HOME": directory, "XDG_CONFIG_HOME": str(root / ".config")}
                output = subprocess.check_output([sys.executable, "-c", discovery, request], env=env, text=True)
                self.assertEqual({c["dispatch"] for c in json.loads(output)["commands"]}, expected)

    @unittest.skipUnless(pi_binary, "Pi CLI is not installed")
    def test_pi_command_candidates_match_the_running_cli_resources(self):
        # The CLI answers locally via stdin. All resources and state belong to this test.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "workspace"
            profile = Path(tmp) / "profile"
            def write(path, text):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf8")
            def extension(name):
                return 'export default pi => { pi.registerCommand("' + name + '", {description:"QA",handler:()=>{}}) }'
            write(profile / "prompts/qa-local.md", "Local template")
            write(root / ".pi/prompts/qa-project.md", "---\nname: qa-wrong-name\n---\nProject template")
            write(root / ".pi/extensions/test.ts", extension("qa-project-action"))
            write(root / "external.ts", extension("qa-external"))
            write(root / "qa-by-path.md", "Explicit template")
            write(root / "a-skill/SKILL.md", "---\nname: qa-skill\ndescription: Local test skill\n---\nTest skill")
            package = Path(tmp) / "bundle"
            write(package / "package.json", json.dumps({"name": "test-package", "pi": {
                "extensions": ["./dist/index.js"], "skills": ["./resources/skills"],
                "prompts": ["./cards/*.md", "!cards/qa-excluded.md"]}}))
            write(package / "dist/index.js", 'export { default } from "./commands.js";')
            write(package / "dist/commands.js", extension("qa-packaged"))
            write(package / "dist/example.js", extension("qa-unregistered"))
            write(package / "cards/qa-card.md", "A prompt template")
            write(package / "cards/qa-filtered.md", "Excluded by package configuration")
            write(package / "cards/qa-excluded.md", "Excluded by its own manifest")
            write(package / "resources/skills/qa-package-skill/SKILL.md",
                  "---\nname: qa-package-skill\ndescription: Packaged skill\n---\nPackaged skill")
            write(profile / "settings.json", json.dumps({"extensions": ["-builtin:llama.cpp"],
                "packages": [{"source": "../bundle", "prompts": ["cards/qa-card.md"]}]}))
            write(root / ".pi/settings.json", json.dumps({"extensions": ["+builtin:llama.cpp"]}))
            env = {**os.environ, "HOME": tmp, "PI_CODING_AGENT_DIR": str(profile),
                   "XDG_CONFIG_HOME": tmp, "XDG_DATA_HOME": tmp, "XDG_CACHE_HOME": tmp}
            for flags in (["--no-approve"], ["--approve"],
                          ["-na", "-ne", "-e", "builtin:llama.cpp"],
                          ["-na", "-ne", "-np", "-ns", "-e", "external.ts", "--prompt-template", "qa-by-path.md",
                           "--skill", "a-skill/SKILL.md"]):
                with self.subTest(flags=flags):
                    native = subprocess.run([pi_binary, "--mode", "rpc", "--offline", "--no-context-files",
                                             "--no-mcp", "--no-tools", *flags], input='{"type":"get_commands"}\n',
                                            text=True, capture_output=True, timeout=15, cwd=root, env=env, check=True)
                    answer = next(v for v in map(json.loads, native.stdout.splitlines()) if v.get("command") == "get_commands")
                    self.assertTrue(answer["success"])
                    names = {"/" + item["name"] for item in answer["data"]["commands"]
                             if item["name"] == "llama" or item["name"].startswith(("qa-", "skill:qa-"))}
                    params = {"agent": "pi", "cwd": str(root), "argv": flags}
                    output = subprocess.check_output([sys.executable, "-I", "-c", discovery, json.dumps(params)], env=env)
                    suggested = {item["dispatch"] for item in json.loads(output)["commands"]}
                    self.assertEqual(suggested, names)
                    if flags == ["--approve"]:
                        by_name = {item["dispatch"]: item for item in json.loads(output)["commands"]}
                        self.assertTrue({"/llama", "/qa-card", "/qa-packaged", "/skill:qa-package-skill"}.issubset(suggested))
                        self.assertEqual(by_name["/qa-card"]["category"], "prompt")
                        self.assertFalse(by_name["/qa-packaged"]["requiresArgs"])
                        self.assertTrue(by_name["/skill:qa-package-skill"]["requiresArgs"])

    def test_packaged_command_tables_honor_the_active_profile_and_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            profile, root = base / "profile", base / "project"
            def write(path, value):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(value, encoding="utf8")
            for package, entry in [("pi-goal-x", "goal.ts"), ("billion-context", "index.js")]:
                write(base / package / "package.json", json.dumps({"name": package, "pi": {"extensions": [entry]}}))
            write(base / "pi-goal-x/goal.ts", "registerGoalCommands(core);")
            write(base / "pi-goal-x/goal-controls.ts", 'export const GOAL_COMMANDS = ['
                  '["one","One","First action"], ["two","Two","Second action"],] as const;\n'
                  'const PI_COMMAND_ROOTS = new Set("settings resume".split(" "));')
            write(base / "billion-context/index.js", 'export { default } from "./pi-native.js";')
            write(base / "billion-context/pi-native.js", 'var PI_COMMAND_NAMES=["acp","custom"];var DEFAULT_PI_COMMANDS=["acp"];'
                  'if(piCommands.has("custom")){pi.registerCommand("custom",{description:"Enabled action"})}'
                  'if(piCommands.has("acp")){pi.registerCommand("acp",{description:"Default action"})}')
            write(profile / "settings.json", json.dumps({"packages": ["../pi-goal-x", "../billion-context"],
                                                         "extensions": ["-builtin:llama.cpp"]}))
            write(profile / "pi-goal-x-settings.json", json.dumps({"commands": {"one": ["old"]}}))
            write(root / ".pi/pi-goal-x-settings.json", json.dumps({"commands": {"one": ["group my-choice"], "two": []}}))
            config = base / "service.json"
            write(config, json.dumps({"pi": {"commands": ["custom"]}}))
            env = {**os.environ, "HOME": tmp, "PI_CODING_AGENT_DIR": str(profile), "BILI_CONFIG_FILE": str(config)}
            def run(**extra):
                request = json.dumps({"agent": "pi", "cwd": str(root), "argv": ["--approve"]})
                result = subprocess.check_output([sys.executable, "-I", "-c", discovery, request], env={**env, **extra})
                return {row["dispatch"] for row in json.loads(result)["commands"]}
            self.assertEqual(run(), {"/custom", "/group", "/goal-settings"})
            self.assertEqual(run(PI_SUBAGENT_CHILD="1"), {"/custom"})
            write(config, json.dumps({"pi": {"commands": False}}))
            self.assertEqual(run(PI_SUBAGENT_DEPTH="2"), set())

    def test_private_pi_directory_and_startup_switches(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            profile = base / "private"
            root = base / "workspace"
            root.mkdir()
            def write(path, value):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(value, encoding="utf8")
            write(profile / "prompts/private.md", "A local prompt")
            write(profile / "skills/check/SKILL.md", "---\nname: check\n---\nTest skill")
            write(profile / "extensions/local.ts", 'pi.registerCommand("check-health", {description: "Health"})')
            write(base / ".pi/agent/prompts/wrong.md", "Other profile")
            env = {**os.environ, "HOME": tmp, "USERPROFILE": tmp, "PI_CODING_AGENT_DIR": str(profile)}
            def dispatch(argv, pid=None):
                request = {"agent": "pi", "cwd": str(root), "pid": pid, "argv": argv}
                process_env = {**env, "PI_CODING_AGENT_DIR": str(base / "other")} if pid else env
                result = subprocess.check_output([sys.executable, "-I", "-c", discovery, json.dumps(request)], env=process_env)
                return {row["dispatch"] for row in json.loads(result)["commands"]}
            self.assertEqual(dispatch([]), {"/private", "/skill:check", "/check-health", "/llama"})
            self.assertEqual(dispatch(["-ns", "--no-extensions"]), {"/private"})
            self.assertFalse(dispatch(["-ns", "-ne", "-np"]))
            write(root / ".pi/prompts/fixture-file.md", "---\nname: unrelated-title\n---\nTest prompt")
            write(root / ".pi/extensions/widget.ts", 'pi.registerCommand("project-action", {description: "Project action"})')
            write(root / "explicit.md", "---\nname: unrelated-title\n---\nExplicit prompt")
            write(root / "explicit.ts", 'pi.registerCommand("explicit-action", {description: "Explicit action"})')
            write(root / "skills/extra/SKILL.md", "---\nname: extra\n---\nExplicit skill")
            self.assertFalse({"/fixture-file", "/project-action"} & dispatch(["--no-approve"]))
            self.assertTrue({"/fixture-file", "/project-action"}.issubset(dispatch(["-a"])))
            self.assertEqual(dispatch(["-na", "-ne", "-np", "-ns", "--prompt-template", "explicit.md",
                                       "-e", "explicit.ts", "--skill", "skills/extra/SKILL.md"]),
                             {"/explicit", "/explicit-action", "/skill:extra"})
            write(profile / "trust.json", json.dumps({str(root.parent): False}))
            self.assertNotIn("/project-action", dispatch([]))
            write(profile / "trust.json", json.dumps({str(root.parent): False, str(root): True}))
            self.assertIn("/project-action", dispatch([]))
            write(profile / "extras/lint/SKILL.md", "---\nname: lint\n---\nLint skill")
            write(profile / "settings.json", json.dumps({"skills": ["extras/lint", "!**/check/**"]}))
            self.assertEqual(dispatch(["-np", "-ne"]), {"/skill:lint"})
            write(root / ".pi/settings.json", json.dumps({"enableSkillCommands": False}))
            self.assertFalse(dispatch(["-np", "-ne"]))
            if Path("/proc/self/environ").is_file():
                child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"], env=env)
                try:
                    self.assertEqual(dispatch(["-ns", "-ne", "--no-approve"], child.pid), {"/private"})
                finally:
                    child.terminate()
                    child.wait()


if __name__ == "__main__":
    unittest.main()
