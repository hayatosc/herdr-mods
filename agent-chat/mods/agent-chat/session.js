import { detectFirstClassAgent } from "./agent-kind.js";
import { launchSessionOptions } from "./launch-options.js";
import { pythonHelper } from "./python-helper.js";

export { detectFirstClassAgent };

// Self-contained Python 3 extractor executed on the target machine (local or remote).
// Reads only standard-library modules (os, re, sys, json, glob, sqlite3).
const SESSION_EXTRACTOR_PY = String.raw`
import datetime, difflib, glob, hashlib, itertools, json, os, re, shutil, sqlite3, subprocess, sys
from contextlib import contextmanager
from pathlib import Path

REQ = json.loads(sys.argv[1])
AGENT = REQ.get("agent")
CWD = os.path.normpath(REQ["cwd"]) if REQ.get("cwd") else ""
PID = REQ.get("pid")
HINT = (REQ.get("conversationHint") or "").lower()
FPS = [f for f in (REQ.get("fingerprint") or []) if f]
SEL_ID = REQ.get("selectedSessionId")
OUTPUT_PAGE = REQ.get("outputPage") or {}
OUTPUT_PAGE_SIZE = 4096
captured_output_page = None
PREV_REV = None if REQ.get("searchHistory") or OUTPUT_PAGE else REQ.get("prevRev")
MAX_TURNS = int(REQ.get("maxTurns") or 40)
CREATED_MS = REQ.get("createdMs")
IS_RESUMED = bool(REQ.get("isResumed"))
RESET_AT = REQ.get("resetAt")
CLEARED_SESSIONS = set(REQ.get("clearedSessions") or [])
LAUNCH_ID = REQ.get("launchSessionId")
if not isinstance(LAUNCH_ID, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", LAUNCH_ID):
    LAUNCH_ID = None

def short(s, limit=90):
    s = re.sub(r"\s+", " ", str(s or "")).strip().strip('"').strip("'")
    return s if len(s) <= limit else s[:limit - 1] + "…"

def fmt_tool(name, args):
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except Exception:
            return f"{name} {short(args, 70)}".strip() if args else str(name)
    if not isinstance(args, dict):
        return str(name)
    for k in ("toolSummary", "CommandLine", "command", "cmd", "Path", "file_path", "filePath", "path", "pattern", "query", "url", "Description"):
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

def plan_steps(name, args):
    key = str(name).lower().split(".")[-1]
    if key not in ("update_plan", "todowrite"):
        return None
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            return None
    if not isinstance(args, dict):
        return None
    rows = args.get("plan") if key == "update_plan" else args.get("todos")
    if not isinstance(rows, list):
        return None
    steps = []
    for row in rows:
        if not isinstance(row, dict):
            continue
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
    r"|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]")

RESULT_CURSOR_UP = re.compile(r"(?:\x1b\[|\x9b)\d{0,4}A")
RESULT_ERASE_LINE = re.compile(r"^\r*(?:\x1b\[|\x9b)2K")
RESULT_FRAME = re.compile(r"^\r*(?:\x1b\[|\x9b)(\d{0,4})A\r*(?:\x1b\[|\x9b)2K")

def result_text(output):
    if RESULT_CURSOR_UP.search(output):
        # A CLI can repaint several progress lines in one saved tool result.
        # Only replace a whole frame when each of its rows is explicitly erased.
        # Strip OSC and other controls before interpreting cursor instructions.
        def keep_redraw(match):
            control = match.group()
            return control if RESULT_CURSOR_UP.fullmatch(control) or RESULT_ERASE_LINE.fullmatch(control) else ""
        source = RESULT_CONTROLS.sub(keep_redraw, output).replace("\r\n", "\n").split("\n")
        rows, i = [], 0
        while i < len(source):
            frame = RESULT_FRAME.match(source[i])
            if frame:
                count = int(frame[1] or 1) or 1
                if count <= len(rows) and i + count <= len(source) and all(
                    RESULT_ERASE_LINE.match(source[i + j]) for j in range(1, count)
                ):
                    del rows[-count:]
                    rows.append(source[i][frame.end():])
                    rows.extend(source[i + 1:i + count])
                    i += count
                    continue
            rows.append(source[i])
            i += 1
        output = "\n".join(rows)
    output = RESULT_CONTROLS.sub("", output).replace("\r\n", "\n")
    if "\r" in output:
        output = "\n".join(line.rstrip("\r").rsplit("\r", 1)[-1] for line in output.split("\n"))
    return output.strip()

def attach_result(item, output, status="returned"):
    global captured_output_page
    if item is None:
        return
    if isinstance(output, list):
        # Text blocks only. Tool responses can also contain base64 images and documents.
        output = "\n".join(b["text"] for b in output if isinstance(b, dict)
                           and b.get("type") in ("text", "input_text", "output_text") and isinstance(b.get("text"), str))
    if not isinstance(output, str):
        output = ""
    output = result_text(output)
    result = {"status": status, "text": output}
    if len(output) > 1200:
        digest = hashlib.sha256(output.encode("utf-8", "surrogatepass")).hexdigest()
        result.update(text=output[:720] + "\n…\n" + output[-440:], ref=digest, length=len(output))
        offset = OUTPUT_PAGE.get("offset")
        if (captured_output_page is None and OUTPUT_PAGE.get("ref") == digest and type(offset) is int and 0 <= offset < len(output)
                and offset % OUTPUT_PAGE_SIZE == 0):
            captured_output_page = {"text": output[offset:offset + OUTPUT_PAGE_SIZE], "offset": offset,
                                    "size": OUTPUT_PAGE_SIZE, "length": len(output), "ref": digest}
    item["result"] = result

def record_call(cur, pending, call_id, name, args):
    item = tool_activity(name, args)
    cur["raw_blocks"].append({"kind": "activity", "item": item})
    if isinstance(call_id, str) and call_id:
        pending[call_id] = item
    return item

def edit_preview(name, args):
    # The tool's requested edit, including calls still awaiting approval.
    key = str(name).lower().split(".")[-1]
    if key not in ("apply_patch", "edit", "multiedit", "edit_file", "replace_file_content", "multi_replace_file_content"):
        return None
    if isinstance(args, str):
        if args.startswith("*** Begin Patch"):
            args = {"patch": args}
        else:
            try:
                args = json.loads(args)
            except ValueError:
                return None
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
        path = args.get("file_path") or args.get("filePath") or args.get("path") or args.get("TargetFile")
        if not isinstance(path, str):
            return None
        files.append(path)
        edits = args.get("edits") or args.get("ReplacementChunks") or [args]
        if not isinstance(edits, list):
            return None
        for edit in edits:
            if not isinstance(edit, dict):
                continue
            old = edit.get("old_string", edit.get("oldText", edit.get("TargetContent")))
            new = edit.get("new_string", edit.get("newText", edit.get("ReplacementContent")))
            if not isinstance(old, str) or not isinstance(new, str):
                continue
            if max(len(old), len(new)) > 80000:
                return None
            hunk = list(difflib.unified_diff(old.splitlines(), new.splitlines(), n=2, lineterm=""))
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

def tool_activity(name, args):
    # Codex can record a single tool invocation inside its JavaScript dispatcher.
    # Decode only a literal patch argument. Never evaluate the recorded program.
    if str(name).split(".")[-1] == "exec" and isinstance(args, str):
        call = re.fullmatch(r'\s*(?:text\(\s*)?await\s+tools\.apply_patch\(\s*("(?:[^"\\]|\\.)*")\s*\)\s*\)?\s*;?\s*', args)
        if call:
            try:
                patch = json.loads(call[1])
            except ValueError:
                patch = None
            if isinstance(patch, str) and patch.startswith("*** Begin Patch"):
                name, args = "apply_patch", patch
    steps = plan_steps(name, args)
    if steps is not None:
        return {"kind": "tool", "title": "Update plan", "steps": steps}
    preview = edit_preview(name, args)
    if preview:
        return {"kind": "tool", "category": "edit", "title": f"{name} · {preview['file']}", "patch": preview}
    kind = str(name).lower().split(".")[-1]
    item = {"kind": "tool", "title": fmt_tool(name, args), "detail": tool_detail(args)}
    if kind in ("view_file", "read", "read_file", "cat"):
        item["category"] = "read"
    elif kind in ("bash", "exec_command", "run_command", "shell", "shell_command"):
        item["category"] = "command"
    elif kind in ("glob", "grep", "find_by_name", "grep_search", "search_web", "web_search_call", "websearch"):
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

def pick_by_fingerprint(paths, require_match=False):
    if not paths:
        return None
    if not FPS:
        return None if require_match else paths[0]
    best, best_score, tied = paths[0], 0, False
    tail_size = min(24576, (32 * 1024 * 1024) // len(paths))
    for p in paths:
        buf = tail_text(p, tail_size)
        score = sum(1 for fp in FPS if fp in buf)
        if score > best_score:
            best_score = score
            best = p
            tied = False
        elif score == best_score:
            tied = True
    if best_score > 0 and not (require_match and tied):
        return best
    return None if require_match else paths[0]

def is_fresh_stale(mtime_sec, path):
    if not CREATED_MS or IS_RESUMED:
        return False
    if int(mtime_sec * 1000) >= int(CREATED_MS) - 5000:
        return False
    if FPS:
        buf = tail_text(path)
        if any(fp in buf for fp in FPS):
            return False
    return True

def codex_thread_id(filename):
    match = re.search(r"-([0-9a-f-]{36})(?:_[0-9a-f-]{36})?\.jsonl(?:\.zst)?$", filename, re.I)
    return match[1].lower() if match else None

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
    before = next((i for i, turn in enumerate(turns) if turn["id"] == search.get("before")), None)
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
            for step in block.get("steps") or []:
                yield " · ".join(filter(None, (step.get("label"), (step.get("status") or "").replace("_", " "))))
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
        if any(isinstance(value, str) and pattern.search(value) for value in values(turn)):
            if len(matches) == 12:
                more = True
                break
            matches.append(turn)
            adjacent = index + (1 if turn["role"] == "user" else -1)
            if 0 <= adjacent < len(turns) and turns[adjacent]["role"] != turn["role"]:
                context[turn["id"]] = turns[adjacent]
    return {"messages": matches[::-1], "matchContext": context, "hasEarlierMatches": more}

def history_page(turns, first_user=None):
    if OUTPUT_PAGE:
        turn = next((m for m in turns if m["id"] == OUTPUT_PAGE.get("messageId")), {})
        block, item = OUTPUT_PAGE.get("block"), OUTPUT_PAGE.get("item")
        blocks = turn.get("blocks") or []
        items = blocks[block].get("items", []) if type(block) is int and 0 <= block < len(blocks) else []
        result = items[item].get("result", {}) if type(item) is int and 0 <= item < len(items) else {}
        return {"outputPage": captured_output_page if result.get("ref") == OUTPUT_PAGE.get("ref") else None}
    if REQ.get("searchHistory"):
        return earlier_matches(turns, REQ["searchHistory"])
    messages = turns[-MAX_TURNS:]
    page = {"messages": messages, "hasEarlier": len(turns) > MAX_TURNS}
    if page["hasEarlier"]:
        first = first_user or next((row for row in turns if row["role"] == "user"), None)
        if first and all(row["id"] != first["id"] for row in messages):
            text = first["text"]
            if len(text) > 2200:
                text = text[:1650] + "\n…\n" + text[-547:]
            page["firstUser"] = {"role": "user", "id": first["id"], "text": text,
                                 "attachments": first.get("attachments", 0)}
    return page

def notice(cur, title, detail=None, failed=False):
    item = {"kind": "notice", "title": title}
    if failed:
        attach_result(item, detail, "failed")
    elif isinstance(detail, str) and detail:
        item["detail"] = detail[:1200]
    cur["raw_blocks"].append({"kind": "activity", "item": item})

def finalize_assistant(turns, cur):
    if not cur:
        return
    blocks = []
    pending_acts = []
    # Keep prior updates in the work log; the latest snapshot gets its own card.
    latest_plan = next((b.get("item") for b in reversed(cur["raw_blocks"])
                        if "steps" in b.get("item", {}) and b["item"].get("result", {}).get("status") != "failed"), None)
    for b in cur["raw_blocks"]:
        if b["kind"] == "activity":
            if b["item"] is latest_plan:
                if pending_acts:
                    blocks.append({"kind": "activities", "items": pending_acts})
                    pending_acts = []
                blocks.append({"kind": "plan", "steps": latest_plan["steps"]})
            else:
                pending_acts.append(b["item"])
        else:
            if pending_acts:
                blocks.append({"kind": "activities", "items": pending_acts})
                pending_acts = []
            txt = (b.get("text") or "").strip()
            if txt:
                proposal = re.fullmatch(r"<proposed_plan>\s*([\s\S]+?)\s*</proposed_plan>", txt) if AGENT == "codex" else None
                if proposal:
                    blocks.append({"kind": "proposal", "text": proposal[1]})
                elif blocks and blocks[-1]["kind"] == "markdown":
                    blocks[-1]["text"] += "\n\n" + txt
                else:
                    blocks.append({"kind": "markdown", "text": txt})
    if pending_acts:
        blocks.append({"kind": "activities", "items": pending_acts})
    if blocks:
        turns.append({
            "id": cur.get("id") or f"a-{len(turns)}",
            "role": "assistant",
            "model": cur.get("model"),
            "timestamp": cur.get("timestamp"),
            "blocks": blocks,
        })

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

def clean_user_text(s):
    s = re.sub(r"<system-reminder>[\s\S]*?</system-reminder>", "", s)
    return s.strip()

def claude_input(text):
    # Claude persists shell output and background notifications in user records.
    if text.startswith("<task-notification>") or re.fullmatch(
        r"(?:<(local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr)>[\s\S]*?</\1>\s*)+", text):
        return ""
    shell = re.fullmatch(r"<bash-input>([\s\S]*)</bash-input>", text)
    if shell:
        return "!" + shell[1]
    if re.fullmatch(r"(?:<command-(name|message|args)>[\s\S]*?</command-\1>\s*)+", text):
        fields = dict(re.findall(r"<command-(name|message|args)>([\s\S]*?)</command-\1>", text))
        name = fields.get("name") or "/" + fields.get("message", "").lstrip("/")
        args = fields.get("args", "").strip()
        if not args and name.lstrip("/") in ("login", "logout", "mcp", "clear", "help", "config", "status", "doctor", "model", "effort", "permissions", "theme", "exit", "quit", "compact"):
            return ""
        return (name + " " + args).strip()
    return text

def after_reset(session_id, updated_ms):
    return not RESET_AT or (session_id not in CLEARED_SESSIONS and updated_ms >= RESET_AT)

def paths_after_reset(paths, session_id):
    if not RESET_AT:
        return paths
    return [p for p in paths if after_reset(session_id(p), os.path.getmtime(p) * 1000)]

def rev_for_file(path):
    st = os.stat(path)
    return f"{st.st_mtime_ns}:{st.st_size}"

def history_revision(path):
    st = os.stat(path)
    return f"{path}:{st.st_ino}:{st.st_mtime_ns}:{st.st_size}:{MAX_TURNS}"

def profile_setting(key):
    # hc may spawn the reader from a different shell/profile than the target CLI.
    if PID:
        try:
            for field in (Path("/proc") / str(PID) / "environ").read_bytes().split(b"\0"):
                name, _, value = field.partition(b"=")
                if name == key.encode():
                    return os.fsdecode(value)
            return None
        except OSError:
            pass
    return os.environ.get(key)

def profile_home():
    return profile_setting("HOME") or profile_setting("USERPROFILE") or str(Path.home())

def copilot_root_event(event, data):
    if not isinstance(data, dict) or event.get("agentId") or data.get("parentToolCallId"):
        return False
    if not data.get("parentAgentTaskId"):
        return True
    # Current Copilot assigns a parent task even to text submitted from the
    # main editor. Spawned task input lacks this user-submission envelope.
    return (event.get("type") == "user.message" and data.get("source") in (None, "user")
            and data.get("hasSubmittedTask") is True and data.get("interactionId")
            and data.get("messageId") and data.get("turnId") is not None)

def copilot_owner():
    # Copilot CLI puts the PID in both the filename and contents of its
    # session lock. A freshly launched process can reuse a dead process's PID.
    directory = REQ.get("copilotConfigDir") or profile_setting("COPILOT_HOME") or os.path.join(profile_home(), ".copilot")
    if not os.path.isabs(directory):
        if not REQ.get("copilotLaunchCwd"):
            return None
        directory = os.path.join(REQ["copilotLaunchCwd"], directory)
    root = Path(directory) / "session-state"
    if REQ.get("copilotRemote") or not root.is_dir():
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
    if len(owned) > 1:
        return None
    selected = owned[0] if owned else SEL_ID
    real_uuid = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
    if selected and not real_uuid.fullmatch(selected):
        return None
    cold = LAUNCH_ID if not RESET_AT and REQ.get("lastResolvedSession") in (None, LAUNCH_ID) else None
    if not selected and not cold and (not CWD or not FPS):
        return None
    exact = selected or (cold if not FPS else None)
    paths = [root / exact / "events.jsonl"] if exact else root.glob("*/events.jsonl")
    candidates, launch = [], None
    for path in paths:
        sid = path.parent.name
        if not real_uuid.fullmatch(sid):
            continue
        try:
            updated = path.stat().st_mtime * 1000
            if not after_reset(sid, updated):
                continue
            if not selected and cold != sid and CREATED_MS and not IS_RESUMED and updated < int(CREATED_MS) - 5000:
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
            if CWD and isinstance(cwd, str) and os.path.normcase(os.path.normpath(cwd)) == os.path.normcase(CWD):
                candidates.append(path)
        except (OSError, ValueError, AttributeError):
            continue
    if selected or not FPS:
        return launch
    # The prompt and session.start both contain workspace/model metadata.
    # Only corroborate against visible root conversation text, never a tool
    # result, injected skill, child task, or metadata shared by sibling tabs.
    hits = []
    size = min(256 * 1024, (16 * 1024 * 1024) // max(1, len(candidates)))
    for path in candidates:
        texts = []
        for line in tail_text(str(path), size).splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            data = event.get("data")
            if copilot_root_event(event, data) and (
                event.get("type") == "assistant.message" or event.get("type") == "user.message" and
                data.get("source") in (None, "user")
            ) and isinstance(data.get("content"), str):
                texts.append(data["content"])
        matched = {fp for fp in FPS if len(fp.strip()) >= 12 and any(fp in text for text in texts)}
        if matched:
            hits.append((path, matched))
    best = sorted(hits, key=lambda item: len(item[1]), reverse=True)
    if best and (len(best) == 1 or len(best[0][1]) > len(best[1][1])):
        unique = best[0][1].difference(*(row[1] for row in best[1:]))
        if len(unique) >= 2 or any(len(fp) >= 32 for fp in unique):
            return best[0][0]
    return None

def run_copilot():
    path = copilot_owner()
    if not path:
        return {"ok": False, "noSession": True, "error": "no active Copilot session"}
    sid = path.parent.name
    rev = history_revision(path)
    if PREV_REV == rev:
        return {"ok": True, "unchanged": True, "rev": rev, "sessionId": sid}
    turns, pending = [], {}
    cur = model = context = title = None
    with path.open("r", encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            data = event.get("data")
            if not copilot_root_event(event, data):
                continue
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
                    continue
                text = data.get("content")
                files = data.get("attachments")
                count = len(files) if isinstance(files, list) else 0
                if not isinstance(text, str) or not (text.strip() or count):
                    continue
                finalize_assistant(turns, cur)
                cur = None
                turns.append({"id": eid or f"u-{len(turns)}", "role": "user", "text": text, "attachments": count, "timestamp": ts})
            elif kind in ("assistant.message", "tool.execution_start", "tool.execution_complete", "tool.user_requested",
                          "session.error", "abort", "session.compaction_complete", "session.task_complete"):
                if kind == "assistant.message" and data.get("model"):
                    if model != data["model"]:
                        context = None
                    model = data["model"]
                cur = ensure_assistant(cur, model, ts)
                if eid and not cur.get("id"):
                    cur["id"] = eid
                if kind == "assistant.message":
                    thinking, text = data.get("reasoningText"), data.get("content")
                    if isinstance(thinking, str) and thinking.strip():
                        cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": thinking[:1200]}})
                    if isinstance(text, str) and text.strip():
                        cur["raw_blocks"].append({"kind": "markdown", "text": text})
                if kind in ("assistant.message", "tool.execution_start", "tool.user_requested"):
                    calls = (data.get("toolRequests") or []) if kind == "assistant.message" else [data]
                    for call in calls:
                        if not isinstance(call, dict):
                            continue
                        cid = call.get("toolCallId")
                        if not isinstance(cid, str) or not cid or cid in pending:
                            continue
                        name = call.get("name") or call.get("toolName") or "tool"
                        args = call.get("arguments")
                        if name == "edit" and isinstance(args, dict) and "old_str" in args:
                            args = {**args, "old_string": args["old_str"], "new_string": args.get("new_str")}
                        item = record_call(cur, pending, cid, name, args)
                        if name == "view":
                            item["category"] = "read"
                        elif name == "powershell":
                            item["category"] = "command"
                elif kind == "tool.execution_complete":
                    result, error = data.get("result") or {}, data.get("error") or {}
                    output = (result.get("content") or result.get("contents")) if isinstance(result, dict) else None
                    if not output and isinstance(error, dict):
                        output = error.get("message")
                    attach_result(pending.get(data.get("toolCallId")), output, "failed" if data.get("success") is False else "returned")
                elif kind == "session.error":
                    notice(cur, "Provider error", data.get("message"), failed=True)
                elif kind == "abort":
                    notice(cur, "Turn interrupted", data.get("reason"))
                elif kind == "session.compaction_complete":
                    ok = data.get("success") is not False
                    notice(cur, "Context compacted" if ok else "Compaction failed", data.get("summaryContent"), failed=not ok)
                elif kind == "session.task_complete" and isinstance(data.get("summary"), str):
                    notice(cur, "Task complete" if data.get("success") is not False else "Task failed",
                           data["summary"], failed=data.get("success") is False)
    finalize_assistant(turns, cur)
    return {"ok": True, "agent": "copilot", "sessionId": sid, "model": model, "context": context,
            "title": title or next((t["text"][:64] for t in turns if t["role"] == "user"), None),
            "rev": rev, **history_page(turns)}

def grok_owner(root):
    # The npm launcher starts one native Grok child. A running shell, tool or
    # background agent elsewhere in its process tree does not own this pane.
    pids = {int(PID)} if PID else set()
    if PID:
        proc = Path("/proc") / str(PID)
        try:
            if Path(os.readlink(proc / "exe")).name in ("node", "bun"):
                for child in (proc / "task" / str(PID) / "children").read_text().split():
                    exe = Path(os.readlink(Path("/proc") / child / "exe")).name
                    if re.fullmatch(r"grok(?:-\d+(?:\.\d+)+(?:-[\w.-]+)?)?", exe):
                        pids.add(int(child))
        except (OSError, ValueError):
            pass
    owned = set()
    try:
        registry = json.loads((root / "active_sessions.json").read_bytes())
    except (OSError, ValueError):
        registry = []
    for row in registry if isinstance(registry, list) else []:
        if not isinstance(row, dict) or row.get("pid") not in pids or not isinstance(row.get("session_id"), str):
            continue
        try:
            ticks = int((Path("/proc") / str(row["pid"]) / "stat").read_text().rsplit(")", 1)[1].split()[19])
        except (OSError, ValueError, IndexError):
            ticks = None
        if ticks is not None and isinstance(row.get("pid_start"), int):
            if row["pid_start"] != ticks:
                continue
        else:
            try:
                opened = datetime.datetime.fromisoformat(row["opened_at"].replace("Z", "+00:00")).timestamp() * 1000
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
                if path.name in ("events.jsonl", "updates.jsonl") and path.parents[2] == base:
                    owned.add(path.parent.name)
            except (OSError, IndexError):
                continue
    if len(owned) > 1:
        return None
    sid = next(iter(owned), None)
    if not sid and not RESET_AT and REQ.get("lastResolvedSession") in (None, LAUNCH_ID):
        sid = LAUNCH_ID
    if not isinstance(sid, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", sid, re.I):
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

def grok_rows(stream, sid):
    # Match the native replay filter. A rewind target is the zero-based
    # opening prompt to discard; old builds have unmarked user chunk runs.
    offsets, starts = [], []
    in_user = marked = False
    previous_index = None
    def read(line):
        try:
            envelope = json.loads(line)
            params = envelope.get("params", envelope)
            # Native fork replay rewrites copied notifications to the new ID.
            if not isinstance(params, dict) or params.get("sessionId") != sid:
                return None
            event = params.get("update")
            if isinstance(event, dict):
                return envelope.get("method", "session/update"), event, envelope.get("timestamp")
        except (ValueError, AttributeError):
            pass
        return None
    while True:
        offset = stream.tell()
        line = stream.readline()
        if not line:
            break
        row = read(line)
        if not row:
            continue
        method, event, _ = row
        kind = event.get("sessionUpdate")
        meta = event.get("_meta") or {}
        if not isinstance(meta, dict):
            meta = {}
        if method == "_x.ai/session/update" and kind == "rewind_marker":
            target = event.get("target_prompt_index")
            if isinstance(target, int) and 0 <= target < len(starts):
                del offsets[starts[target]:]
                del starts[target:]
            in_user = False
            continue
        if method == "session/update" and kind == "user_message_chunk" and not meta.get("hostTurn"):
            index = meta.get("promptIndex")
            marked |= index is not None
            if (not in_user or index != previous_index) and (index is not None or not marked):
                starts.append(len(offsets))
                offsets.append((offset, True))
            elif index is not None or not marked:
                offsets.append((offset, False))
            in_user, previous_index = True, index
        else:
            in_user = False
            if kind != "user_message_chunk":
                offsets.append((offset, False))
    for offset, new_user in offsets:
        stream.seek(offset)
        row = read(stream.readline())
        if row:
            yield offset, new_user, *row

def run_grok():
    directory = profile_setting("GROK_HOME") or os.path.join(profile_home(), ".grok")
    owner = grok_owner(Path(directory)) if os.path.isabs(directory) else None
    if not owner:
        return {"ok": False, "noSession": True, "error": "no confirmed Grok session"}
    path, summary = owner
    sid = path.parent.name
    rev = history_revision(path) + ":" + rev_for_file(path.with_name("summary.json"))
    if PREV_REV == rev:
        return {"ok": True, "unchanged": True, "rev": rev, "sessionId": sid}
    turns, calls = [], {}
    cur = user = None
    model = summary.get("current_model_id")
    with path.open("rb") as stream:
        for offset, new_user, method, event, ts in grok_rows(stream, sid):
            kind = event.get("sessionUpdate")
            content = event.get("content") or {}
            meta = event.get("_meta") or {}
            if method == "_x.ai/session/update":
                reason = event.get("stop_reason")
                if kind == "turn_completed" and reason in ("cancelled", "rate_limit", "max_tokens", "refusal"):
                    cur = ensure_assistant(cur, model, ts)
                    notice(cur, "Turn interrupted" if reason == "cancelled" else "Turn stopped", reason.replace("_", " "))
                continue
            if method != "session/update":
                continue
            if kind == "user_message_chunk" and isinstance(content, dict):
                cm = content.get("_meta") or {}
                if not isinstance(cm, dict) or cm.get("bashCommand") is not None:
                    continue
                if new_user:
                    finalize_assistant(turns, cur)
                    cur = user = None
                text = cm.get("displayText") or (content.get("text") if content.get("type") == "text" else "")
                if isinstance(text, str):
                    text = re.sub(r"<(fork-context|resume-context)>[\s\S]*?</\1>\s*", "", text)
                else:
                    text = ""
                attachment = content.get("type") in ("image", "audio", "resource", "resource_link")
                if not text and not attachment:
                    continue
                if user is None:
                    user = {"id": f"u-{offset}", "role": "user", "text": "", "attachments": 0, "timestamp": ts}
                    turns.append(user)
                user["text"] += text
                user["attachments"] += int(attachment)
                continue
            if kind not in ("agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"):
                continue
            user = None
            cur = ensure_assistant(cur, model, ts)
            cur.setdefault("id", f"a-{offset}")
            blocks = cur["raw_blocks"]
            if kind in ("agent_message_chunk", "agent_thought_chunk"):
                text = content.get("text") if isinstance(content, dict) and content.get("type") == "text" else None
                if not isinstance(text, str) or not text:
                    continue
                if kind == "agent_message_chunk":
                    if blocks and blocks[-1]["kind"] == "markdown":
                        blocks[-1]["text"] += text
                    else:
                        blocks.append({"kind": "markdown", "text": text})
                elif blocks and blocks[-1].get("item", {}).get("kind") == "thinking":
                    item = blocks[-1]["item"]
                    item["detail"] = (item["detail"] + text)[:1200]
                else:
                    blocks.append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": text[:1200]}})
            elif kind == "plan":
                entries = event.get("entries") or []
                steps = [{"step": e.get("content"), "status": e.get("status")} for e in entries if isinstance(e, dict)]
                blocks.append({"kind": "activity", "item": tool_activity("update_plan", {"plan": steps})})
            else:
                cid = event.get("toolCallId")
                if not isinstance(cid, str) or not cid:
                    continue
                tool = (meta.get("x.ai/tool") or {}) if isinstance(meta, dict) else {}
                name = tool.get("name") if isinstance(tool, dict) else None
                item = calls.get(cid)
                raw = event.get("rawInput")
                args = {k: raw[k] for k in ("command", "description", "path", "file_path", "target_file", "pattern", "query")
                        if isinstance(raw, dict) and isinstance(raw.get(k), str)}
                if item is None:
                    item = record_call(cur, calls, cid, name or event.get("title") or "Tool", args or None)
                elif args:
                    item["detail"] = tool_detail(args)
                if isinstance(event.get("title"), str) and event["title"].strip():
                    item["title"] = short(event["title"], 160)
                if event.get("kind") in ("read", "edit", "search", "execute"):
                    item["category"] = "command" if event["kind"] == "execute" else event["kind"]
                pieces = []
                for part in content if isinstance(content, list) else []:
                    if not isinstance(part, dict):
                        continue
                    if part.get("type") == "diff":
                        patch = edit_preview("edit", {"path": part.get("path"), "oldText": part.get("oldText") or "", "newText": part.get("newText") or ""})
                        if patch:
                            item["patch"] = patch
                    if part.get("type") == "content" and isinstance(part.get("content"), dict):
                        pieces.append(part["content"])
                status = event.get("status")
                if pieces:
                    attach_result(item, pieces, status or "in_progress")
                elif status in ("completed", "failed"):
                    item.setdefault("result", {"text": ""})["status"] = status
    finalize_assistant(turns, cur)
    title = summary.get("generated_title") or summary.get("session_summary") or next((m["text"][:64] for m in turns if m["role"] == "user"), None)
    return {"ok": True, "agent": "grok", "sessionId": sid, "rev": rev, "model": model, "title": title, **history_page(turns)}

def opencode_activity(block):
    state = block.get("state") or {}
    item = tool_activity(block.get("tool") or block.get("name") or "tool", state.get("input"))
    if state.get("status") in ("completed", "error"):
        failed = state["status"] == "error"
        output = state.get("error") if failed else state.get("content", state.get("output"))
        if isinstance(output, dict):
            output = output.get("message")
        attach_result(item, output, "failed" if failed else "completed")
    return {"kind": "activity", "item": item}

# ---------------- ANTIGRAVITY ----------------
def run_antigravity():
    base = os.path.join(profile_home(), ".gemini", "antigravity-cli", "brain")
    target_uuid = SEL_ID
    if not target_uuid and PID:
        fd_dir = f"/proc/{PID}/fd"
        if os.path.isdir(fd_dir):
            for name in os.listdir(fd_dir):
                try:
                    lnk = os.readlink(os.path.join(fd_dir, name))
                except Exception:
                    continue
                m = re.search(r"/(?:presence|conversations)/([0-9a-f-]{36})\.(?:lock|db)", lnk)
                if m:
                    target_uuid = m.group(1)
                    break
    all_paths = paths_after_reset(
        glob.glob(os.path.join(base, "*/.system_generated/logs/transcript.jsonl")),
        lambda p: p.split(os.sep)[-4],
    )
    all_paths.sort(key=os.path.getmtime, reverse=True)
    cands = []
    for p in all_paths[:8]:
        uid = p.split(os.sep)[-4]
        cands.append({"id": uid, "title": uid[:8], "updated": int(os.path.getmtime(p))})

    if target_uuid:
        path = next((p for p in all_paths if p.split(os.sep)[-4] == target_uuid), None)
    elif HINT:
        matches = [p for p in all_paths if p.split(os.sep)[-4].lower().startswith(HINT)]
        path = matches[0] if len(matches) == 1 else pick_by_fingerprint(matches, require_match=True)
    else:
        path = launch_match(all_paths, lambda p: p.split(os.sep)[-4].lower(), require_match=bool(PID or CWD))
    if not path or not os.path.exists(path):
        return {"ok": False, "noSession": True, "error": "no antigravity transcript"}
    if not target_uuid and is_fresh_stale(os.path.getmtime(path), path):
        return {"ok": False, "noSession": True, "error": "stale antigravity transcript"}

    sid = path.split(os.sep)[-4]
    rev = history_revision(path)
    if PREV_REV == rev:
        return {"ok": True, "unchanged": True, "rev": rev, "sessionId": sid}

    turns = []
    cur = None
    model = None
    context = None
    agy_calls = {}
    with open(path, "r", errors="replace") as f:
        for line in f:
            try:
                o = json.loads(line)
            except Exception:
                continue
            t = o.get("type")
            if t == "USER_INPUT" and o.get("source") == "USER_EXPLICIT":
                agy_calls = {}
                finalize_assistant(turns, cur)
                cur = None
                raw = o.get("content") or ""
                m = re.search(r"<USER_REQUEST>\s*([\s\S]*?)\s*</USER_REQUEST>", raw)
                txt = m.group(1).strip() if m else re.sub(r"<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>", "", raw).strip()
                media = o.get("media") or []
                if txt or media:
                    turns.append({
                        "id": f"u-{len(turns)}",
                        "role": "user",
                        "text": txt or "[image]",
                        "attachments": len(media),
                        "timestamp": o.get("created_at"),
                    })
            elif t == "PLANNER_RESPONSE":
                model = o.get("model") or model
                inp = (o.get("input_tokens") or 0) + (o.get("cache_read_tokens") or 0)
                outp = o.get("output_tokens") or 0
                if inp or outp:
                    context = f"{inp // 1000}K in · {outp} out"
                cur = ensure_assistant(cur, model, o.get("created_at"))
                th = (o.get("thinking") or "").strip()
                if th:
                    cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": th[:1200]}})
                agy_calls = {}
                for tc in (o.get("tool_calls") or []):
                    if isinstance(tc, dict):
                        name = tc.get("name") or "tool"
                        item = tool_activity(name, tc.get("args"))
                        cur["raw_blocks"].append({"kind": "activity", "item": item})
                        agy_calls.setdefault(str(name).upper(), []).append(item)
                cnt = (o.get("content") or "").strip()
                if cnt:
                    cur["raw_blocks"].append({"kind": "markdown", "text": cnt})
            elif t in agy_calls and len(agy_calls[t]) == 1:
                # A transcript step has a type but may omit its call ID.
                # Repeated same-name calls in a parallel batch are ambiguous.
                state = str(o.get("status") or "").upper()
                if state in ("DONE", "ERROR", "FAILED"):
                    attach_result(agy_calls.pop(t)[0], o.get("content"), "completed" if state == "DONE" else "failed")
            elif t == "ERROR_MESSAGE":
                cur = ensure_assistant(cur, model, o.get("created_at"))
                notice(cur, "Provider error", o.get("content"), failed=True)
    finalize_assistant(turns, cur)
    title = next((t["text"][:48] for t in turns if t["role"] == "user" and t.get("text")), sid[:8])
    return {
        "ok": True, "unchanged": False, "agent": "antigravity",
        "sessionId": sid, "title": title, "model": model, "context": context,
        "rev": rev, "candidates": cands, **history_page(turns),
    }

# ---------------- CLAUDE CODE ----------------
def run_claude():
    config = profile_setting("CLAUDE_CONFIG_DIR") or os.path.join(profile_home(), ".claude")
    base = os.path.join(config, "projects")
    paths = []
    if CWD:
        enc = re.sub(r"[^A-Za-z0-9]", "-", CWD)
        pdir = os.path.join(base, enc)
        if os.path.isdir(pdir):
            paths = glob.glob(os.path.join(pdir, "*.jsonl"))
    else:
        paths = glob.glob(os.path.join(base, "*/*.jsonl"))
    if LAUNCH_ID and not RESET_AT:
        paths = list(set(paths).union(glob.glob(os.path.join(base, "*", LAUNCH_ID + ".jsonl"))))
    paths = paths_after_reset(paths, lambda p: os.path.splitext(os.path.basename(p))[0])
    paths.sort(key=os.path.getmtime, reverse=True)
    if not paths:
        return {"ok": False, "noSession": True, "error": "no claude sessions"}

    cands = [{"id": os.path.splitext(os.path.basename(p))[0], "title": os.path.splitext(os.path.basename(p))[0][:12], "updated": int(os.path.getmtime(p))} for p in paths[:8]]
    session_id = SEL_ID
    if PID and not session_id:
        try:
            with open(os.path.join(config, "sessions", f"{PID}.json")) as f:
                owner = json.load(f)
            if str(owner.get("pid")) == str(PID):
                session_id = owner.get("sessionId")
        except (OSError, ValueError):
            pass
    def claude_id(p):
        return os.path.splitext(os.path.basename(p))[0].lower()
    path = next((p for p in paths if claude_id(p) == session_id.lower()), None) if session_id else launch_match(paths, claude_id, require_match=len(paths) > 1)
    if not path or is_fresh_stale(os.path.getmtime(path), path):
        return {"ok": False, "noSession": True, "error": "no active claude session"}

    sid = os.path.splitext(os.path.basename(path))[0]
    rev = history_revision(path)
    if PREV_REV == rev:
        return {"ok": True, "unchanged": True, "rev": rev, "sessionId": sid}

    turns = []
    cur = None
    model = None
    title = None
    custom_title = None
    context = None
    pending = {}
    seen_entries = set()
    seen_prompts = set()
    with open(path, "r", errors="replace") as f:
        for line in f:
            try:
                o = json.loads(line)
            except Exception:
                continue
            t = o.get("type")
            entry_id = o.get("uuid")
            if t in ("user", "assistant", "attachment") and (o.get("isSidechain") or o.get("isMeta") or o.get("isCompactSummary")):
                continue
            if t in ("user", "assistant", "attachment", "system") and isinstance(entry_id, str) and entry_id:
                if entry_id in seen_entries:
                    continue
                seen_entries.add(entry_id)
            if t == "ai-title" and o.get("aiTitle"):
                title = o["aiTitle"]
            elif t == "custom-title" and isinstance(o.get("customTitle"), str):
                custom_title = o["customTitle"].strip() or None
            elif t == "cost-state" and o.get("totalCostUSD") is not None:
                context = "$" + f"{float(o['totalCostUSD']):.3f}"
            elif t == "system" and o.get("subtype") == "compact_boundary":
                cur = ensure_assistant(cur, model, o.get("timestamp"), entry_id)
                notice(cur, "Context compacted")
            elif t in ("user", "attachment"):
                prompt_id = entry_id
                if t == "attachment":
                    # A prompt delivered during a tool turn may exist only as
                    # this attachment. Queue-operation rows also cover inputs
                    # that the user took back before delivery.
                    queued = o.get("attachment")
                    if not isinstance(queued, dict) or queued.get("type") != "queued_command" or queued.get("commandMode") != "prompt":
                        continue
                    origin = queued.get("origin")
                    author = origin.get("kind") if isinstance(origin, dict) else None
                    if (author != "human" and not (author is None and queued.get("typedByPerson") is True)) or queued.get("isMeta") or queued.get("promptRewritten"):
                        continue
                    c = queued.get("prompt")
                    prompt_id = queued.get("source_uuid") or entry_id
                else:
                    c = (o.get("message") or {}).get("content")
                txt = ""
                attachments = 0
                if isinstance(c, str):
                    txt = clean_user_text(c)
                elif isinstance(c, list):
                    attachments = sum(1 for b in c if isinstance(b, dict) and b.get("type") in ("image", "document"))
                    for b in c:
                        if t == "user" and isinstance(b, dict) and b.get("type") == "tool_result":
                            item = pending.pop(b.get("tool_use_id"), None)
                            status = {"interrupted": "interrupted", "user-rejected": "rejected"}.get(o.get("toolDenialKind"))
                            attach_result(item, b.get("content"), status or ("failed" if b.get("is_error") else "returned"))
                    parts = [b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text"]
                    txt = clean_user_text("\n".join(parts))
                if txt or attachments:
                    if not attachments and txt in ("[Request interrupted by user]", "[Request interrupted by user for tool use]"):
                        cur = ensure_assistant(cur, model, o.get("timestamp"), entry_id)
                        notice(cur, "Turn interrupted")
                        continue
                    txt = claude_input(txt)
                    if not txt and not attachments:
                        continue
                    row_id = None
                    if isinstance(prompt_id, str) and prompt_id:
                        if prompt_id in seen_prompts:
                            continue
                        seen_prompts.add(prompt_id)
                        row_id = "u-" + prompt_id
                    finalize_assistant(turns, cur)
                    cur = None
                    turns.append({"id": row_id or f"u-{len(turns)}", "role": "user", "text": txt, "attachments": attachments, "timestamp": o.get("timestamp")})
            elif t == "assistant":
                msg = o.get("message") or {}
                if msg.get("model") and msg["model"] != "<synthetic>":
                    model = msg["model"]
                cur = ensure_assistant(cur, model, o.get("timestamp"), entry_id)
                c = msg.get("content")
                if isinstance(c, list):
                    for b in c:
                        if not isinstance(b, dict):
                            continue
                        bt = b.get("type")
                        if bt == "thinking":
                            th = (b.get("thinking") or "").strip()
                            if th:
                                cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": th[:1200]}})
                        elif bt == "tool_use":
                            record_call(cur, pending, b.get("id"), b.get("name", "tool"), b.get("input"))
                        elif bt == "text":
                            txt = (b.get("text") or "").strip()
                            if txt:
                                if o.get("isApiErrorMessage"):
                                    notice(cur, "Provider error", txt, failed=True)
                                else:
                                    cur["raw_blocks"].append({"kind": "markdown", "text": txt})
    finalize_assistant(turns, cur)
    return {
        "ok": True, "unchanged": False, "agent": "claude",
        "sessionId": sid, "title": custom_title or title or next((t["text"][:64] for t in turns if t["role"] == "user"), None), "model": model, "context": context,
        "rev": rev, "candidates": cands, **history_page(turns),
    }

# ---------------- PI AGENT ----------------
PI_PROGRESS_ENV = {}

def pi_sources():
    # Pi resolves these from the agent's environment, which may differ from hc.
    keys = ("PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "HOME", "USERPROFILE", "PI_SUBAGENTS_TEMP_ROOT", "TMPDIR")
    env = {k: os.environ.get(k) for k in keys}
    argv = REQ.get("piSessionArgs") or []
    started_ms = CREATED_MS or 0
    if PID:
        proc = Path("/proc") / str(PID)
        try:
            foreground = os.fsdecode((proc / "cmdline").read_bytes()).split("\0")
            if REQ.get("piSessionArgs") is None:
                argv = foreground[:foreground.index("--")] if "--" in foreground else foreground
            # A shell terminal can predate the Pi program launched inside it.
            ticks = int((proc / "stat").read_text().rsplit(")", 1)[1].split()[19])
            boot = next(line.split()[1] for line in Path("/proc/stat").read_text().splitlines() if line.startswith("btime "))
            started_ms = max(started_ms, int((int(boot) + ticks / os.sysconf("SC_CLK_TCK")) * 1000))
        except (OSError, ValueError, IndexError, StopIteration, AttributeError):
            pass
        try:
            process_env = {}
            for setting in (proc / "environ").read_bytes().split(b"\0"):
                k, _, v = setting.partition(b"=")
                if os.fsdecode(k) in keys:
                    process_env[os.fsdecode(k)] = os.fsdecode(v)
            env = process_env
        except OSError:
            pass
    PI_PROGRESS_ENV.update(env)
    def option(name):
        for index in range(len(argv) - 2, -1, -1):
            if argv[index] == name:
                return argv[index + 1]
        return None
    session = option("--session")
    requested_id = option("--session-id")
    resumed = IS_RESUMED or bool(session or requested_id) or any(arg in ("--continue", "-c", "--resume", "-r") for arg in argv)
    if "--no-session" in argv:
        return [], started_ms, resumed, None, False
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
                custom_dir = json.loads(settings.read_text(encoding="utf8")).get("sessionDir")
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
                row = json.loads(stream.readline(65536))
            return row if isinstance(row, dict) else {}
        except (ValueError, OSError):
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
    matches, id_matches = [], []
    roots = {os.path.normcase(os.path.normpath(r)) for r in roots}
    for path in candidates:
        meta = header(path)
        if meta.get("type") == "session":
            saved = meta.get("cwd")
            if not isinstance(saved, str) or (roots and os.path.normcase(os.path.normpath(saved)) not in roots):
                continue
            sid = meta.get("id")
            if isinstance(sid, str) and (sid == requested_id or (session and not explicit and sid.startswith(session))):
                id_matches.append(str(path))
        elif custom or explicit or not meta:
            continue
        matches.append(str(path))
    if not preferred and len(id_matches) == 1:
        preferred = id_matches[0]
    return matches, started_ms, resumed, preferred, bool(session or requested_id)

def pi_session_match(paths, samples, started_ms, resumed, preferred, has_selector):
    if SEL_ID:
        selected = [p for p in paths if os.path.basename(p) == SEL_ID]
        return selected[0] if len(selected) == 1 else None
    if not has_selector and len(paths) == 1 and (resumed or os.path.getmtime(paths[0]) * 1000 >= started_ms - 5000):
        return paths[0]
    if not samples:
        match = pick_by_fingerprint(paths, require_match=True) if len(paths) <= 6 else None
        if match:
            return match
        if not FPS and preferred in paths and not RESET_AT and not any(
            p != preferred and os.path.getmtime(p) * 1000 >= started_ms - 5000 for p in paths
        ):
            return preferred
        return None
    # Match the terminal's rendered letters and digits. Markdown punctuation,
    # TUI borders, wrapping and JSON quoting often hide every verbatim match.
    # Refuse ties and insist on evidence unique to this file.
    scores = []
    # Long-lived workspaces can have hundreds of sessions. Compare every
    # candidate within the read budget instead of dropping the entire lookup.
    tail_size = min(512 * 1024, (32 * 1024 * 1024) // len(paths))
    for path in paths:
        tail = re.sub(r"[\W_]+", "", tail_text(path, tail_size)).lower()
        hits = {s for s in samples if s in tail}
        if hits:
            scores.append((path, hits))
    if not scores:
        return None
    scores.sort(key=lambda pair: len(pair[1]), reverse=True)
    best, hits = scores[0]
    if len(scores) > 1 and len(hits) == len(scores[1][1]):
        return None
    unique = hits.difference(*(other for _, other in scores[1:]))
    if len(unique) >= 2 or any(len(s) >= 32 for s in unique):
        return best
    return None

def pi_branch(path):
    # On reload Pi 1.5 sets the persisted leaf to the last non-header entry.
    # Index offsets, not raw messages (a single tool result can contain media).
    with open(path, "rb") as stream:
        nodes, sequential = {}, []
        leaf = None
        while True:
            offset = stream.tell()
            line = stream.readline()
            if not line:
                break
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if not isinstance(row, dict) or row.get("type") == "session":
                continue
            key = row.get("id")
            if isinstance(key, str) and "parentId" in row:
                nodes[key] = (offset, row.get("parentId"))
                leaf = key
            elif leaf is None:
                sequential.append(offset)
        if leaf is None:
            offsets = sequential   # Pi v1 logs were linear.
        else:
            offsets, visited = [], set()
            while isinstance(leaf, str) and leaf in nodes and leaf not in visited:
                visited.add(leaf)
                offset, leaf = nodes[leaf]
                offsets.append(offset)
            offsets.reverse()
        for offset in offsets:
            stream.seek(offset)
            yield json.loads(stream.readline())

def progress_json(path):
    try:
        if path.is_symlink() or not path.is_file():
            return {}
        with path.open("rb") as stream:
            raw = stream.read(2 * 1024 * 1024)
        value = json.JSONDecoder().raw_decode(raw.decode("utf-8", "ignore").lstrip())[0]
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}

def pi_goal_summary(goal):
    if not isinstance(goal, dict) or not isinstance(goal.get("objective"), str):
        return None
    tasks = []
    def visit(items, depth):
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict) or not isinstance(item.get("title"), str):
                continue
            tasks.append({"title": short(item["title"], 240), "status": short(item.get("status"), 32),
                          "current": bool(item.get("id") and item["id"] == goal.get("currentTaskId")), "depth": depth})
            if depth < 12:
                visit(item.get("subtasks"), depth + 1)
    task_list = goal.get("taskList")
    if isinstance(task_list, dict):
        visit(task_list.get("tasks"), 0)
    return {"id": goal.get("id"), "objective": short(goal["objective"], 800), "status": short(goal.get("status"), 32),
            "tasks": tasks[:80], "total": len(tasks), "done": sum(t["status"] == "complete" for t in tasks),
            "skipped": sum(t["status"] == "skipped" for t in tasks),
            "current": next((t["title"] for t in tasks if t["current"]), None),
            "reason": short(goal.get("pauseReason"), 320), "verify": short(goal.get("verificationContract"), 400)}

def pi_progress(sid, source):
    if not isinstance(source, dict) or source.get("sessionId") != sid:
        return {}
    goal_id = source.get("goalId")
    files = []
    if isinstance(goal_id, str) and goal_id:
        root = Path(source["storageRoot"]) if source.get("storageRoot") else Path(source.get("cwd") or CWD) / ".pi" / "goals"
        suffix = re.sub(r"[^a-zA-Z0-9_-]", "_", goal_id)[:80]
        for folder, prefix in [(root, "active_goal_"), (root / "archived", "goal_")]:
            if not folder.is_symlink():
                files.extend(("goal", p) for p in sorted(folder.glob(prefix + "*_" + suffix + ".md"), reverse=True)[:4])
    runs = source.get("runs") or []
    calls = source.get("calls") or []
    if runs or calls:
        import tempfile
        from urllib.parse import quote
        custom = PI_PROGRESS_ENV.get("PI_SUBAGENTS_TEMP_ROOT")
        scope = "uid-" + str(os.getuid()) if hasattr(os, "getuid") else "user-" + (re.sub(r"[^a-zA-Z0-9._-]+", "-", os.environ.get("USERNAME", "unknown")).strip("-") or "unknown")
        base = Path(custom) if custom else Path(PI_PROGRESS_ENV.get("TMPDIR") or tempfile.gettempdir()) / ("pi-subagents-" + scope)
        base = base / "async-subagent-runs"
        # A run can already be working while its tool invocation is still open.
        run_ids = dict.fromkeys(r for r in runs if isinstance(r, str) and re.fullmatch(r"[\w-]{1,160}", r))
        for call in calls:
            if not isinstance(call, str) or not call:
                continue
            # pi-subagents uses encodeURIComponent for portable names and a digest otherwise.
            segment = quote(call, safe="-_.!~*'()")
            if (len(segment) > 255 or segment.endswith(".") or "%5C" in segment.upper()
                    or re.search(r"\.[A-Za-z][A-Za-z0-9]{0,7}$", segment)
                    or re.match(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", segment, re.I)):
                segment = "~sha256-" + hashlib.sha256(call.encode()).hexdigest()
            for marker in (base / ".active-runs" / "tool-calls" / segment).glob("*"):
                if re.fullmatch(r"[\w-]{1,160}", marker.name):
                    run_ids[marker.name] = None
            for marker in (base / ".terminal-runs" / "@tool-calls" / segment).glob("*.json"):
                rid = progress_json(marker).get("runId")
                if isinstance(rid, str) and re.fullmatch(r"[\w-]{1,160}", rid):
                    run_ids[rid] = None
        files += [("run", base / rid / "status.json") for rid in run_ids if not (base / rid).is_symlink()]
    readable = []
    for kind, p in files:
        try:
            readable.append((kind, p, rev_for_file(p)))
        except OSError:
            pass
    stamp = hashlib.sha256(json.dumps([(str(p), rev) for _, p, rev in readable]).encode()).hexdigest()
    if REQ.get("progressRev") == stamp and PREV_REV and source == REQ.get("progressSource"):
        return {"progressRev": stamp}
    goal, members = None, []
    for kind, p, _ in readable:
        value = progress_json(p)
        if kind == "goal":
            if not goal and value.get("id") == goal_id:
                goal = pi_goal_summary(value)
            continue
        if value.get("sessionId") not in (source.get("owner"), source.get("path")) or not value.get("sessionId"):
            continue
        steps = value.get("steps")
        if not isinstance(steps, list) or not steps:
            steps = [{"agent": value.get("mode") or "Subagent", "status": value.get("state")}]
        for step in steps:
            if not isinstance(step, dict):
                continue
            members.append({"name": short(step.get("agent") or step.get("sessionName") or "Subagent", 90),
                            "status": short(step.get("status") or value.get("state"), 32),
                            "detail": short(step.get("progressText") or step.get("description") or step.get("sessionName"), 300)})
    return {"progressRev": stamp, "progress": {"goal": goal, "members": members}}

def run_pi():
    paths, started_ms, resumed, preferred, has_selector = pi_sources()
    paths = paths_after_reset(paths, os.path.basename)
    paths.sort(key=lambda p: (os.path.getmtime(p), p), reverse=True)
    if not paths:
        return {"ok": False, "noSession": True, "error": "no pi sessions"}

    cands = [{"id": os.path.basename(p), "title": os.path.basename(p).split("_")[-1].replace(".jsonl", "")[:12], "updated": int(os.path.getmtime(p))} for p in paths[:8]]
    samples = [s for s in REQ.get("piScreen", []) if isinstance(s, str) and len(s) >= 18]
    # Unchanged screen, process and candidate revisions mean the same answer.
    stamps = {p: rev_for_file(p) for p in paths}
    digest = hashlib.sha256(json.dumps([PID, CWD, SEL_ID, resumed, started_ms, preferred, has_selector, MAX_TURNS, stamps, samples, FPS]).encode()).hexdigest()
    previous = PREV_REV.split(":", 3) if isinstance(PREV_REV, str) else []
    if len(previous) == 4 and previous[:2] == ["pi", digest]:
        return {"ok": True, "unchanged": True, "rev": PREV_REV, "historyRev": previous[2], "sessionId": previous[3], **pi_progress(previous[3], REQ.get("progressSource"))}
    path = pi_session_match(paths, samples, started_ms, resumed, preferred, has_selector)
    if not path:
        return {"ok": False, "noSession": True, "error": "no active pi session"}

    sid = os.path.basename(path)
    # A redraw can change the matching evidence without changing the file.
    # Reconfirm ownership above, then skip replay and the large wire response.
    history = hashlib.sha256(json.dumps([PID, path, stamps[path], MAX_TURNS, cands]).encode()).hexdigest()
    rev = ":".join(("pi", digest, history, sid))
    if len(previous) == 4 and previous[0] == "pi" and previous[2:] == [history, sid]:
        return {"ok": True, "unchanged": True, "rev": rev, "historyRev": history, "sessionId": sid, **pi_progress(sid, REQ.get("progressSource"))}

    turns = []
    cur = None
    model = None
    provider = None
    thinking_lvl = None
    pending = {}
    with open(path, "rb") as stream:
        try:
            header = json.loads(stream.readline())
        except ValueError:
            header = {}
    source = {"sessionId": sid, "owner": header.get("id") if isinstance(header, dict) and header.get("type") == "session" else None,
              "path": str(path), "cwd": header.get("cwd") if isinstance(header, dict) else CWD, "runs": [], "calls": []}
    legacy_goal, sync_members = None, []
    for o in pi_branch(path):
        t = o.get("type")
        if t == "custom":
            data = o.get("data")
            if isinstance(data, dict) and o.get("customType") == "pi-goal-focus":
                source["goalId"] = data.get("focusedGoalId")
                source["storageRoot"] = data.get("storageRoot") if isinstance(data.get("storageRoot"), str) else None
                legacy_goal = None
            elif isinstance(data, dict) and o.get("customType") == "pi-goal-state" and "goalId" not in source:
                legacy_goal = pi_goal_summary(data.get("goal"))
        elif t == "model_change":
            model = o.get("modelId") or model
            provider = o.get("provider") or provider
        elif t == "thinking_level_change":
            thinking_lvl = o.get("thinkingLevel") or thinking_lvl
        elif t == "compaction":
            cur = ensure_assistant(cur, model, o.get("timestamp"))
            notice(cur, "Context compacted", o.get("summary"))
        elif t == "custom_message" and o.get("display") is True:
            content = o.get("content")
            detail = content if isinstance(content, str) else "\n".join(b["text"] for b in (content or []) if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
            cur = ensure_assistant(cur, model, o.get("timestamp"))
            cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "notice", "title": str(o.get("customType") or "Session notice")[:100], "detail": detail[:1200]}})
        elif t == "message":
            msg = o.get("message") or {}
            role = msg.get("role")
            c = msg.get("content")
            if role == "user":
                txt = c if isinstance(c, str) else "\n".join(b.get("text", "") for b in (c or []) if isinstance(b, dict) and b.get("type") == "text")
                txt = txt.strip()
                attachments = sum(1 for b in c if isinstance(b, dict) and b.get("type") == "image") if isinstance(c, list) else 0
                if txt or attachments:
                    finalize_assistant(turns, cur)
                    cur = None
                    turns.append({"id": f"u-{len(turns)}", "role": "user", "text": txt, "attachments": attachments, "timestamp": o.get("timestamp")})
            elif role == "toolResult":
                if msg.get("toolName") == "subagent" and isinstance(msg.get("details"), dict):
                    details = msg["details"]
                    rid = details.get("asyncId") or details.get("runId")
                    if isinstance(rid, str):
                        source["runs"].append(rid)
                        if msg.get("toolCallId") in source["calls"]:
                            source["calls"].remove(msg["toolCallId"])
                    for result in details.get("results") or []:
                        if isinstance(result, dict) and not details.get("asyncId") and result.get("agent") and isinstance(result.get("exitCode"), int):
                            sync_members.append({"name": short(result["agent"]), "detail": short(result.get("task"), 300),
                                                 "status": "complete" if result["exitCode"] == 0 else "failed"})
                attach_result(pending.pop(msg.get("toolCallId"), None), c, "failed" if msg.get("isError") else "returned")
            elif role == "assistant":
                model = msg.get("model") or model
                provider = msg.get("provider") or provider
                cur = ensure_assistant(cur, model, o.get("timestamp"))
                for b in c if isinstance(c, list) else []:
                    if not isinstance(b, dict):
                        continue
                    bt = b.get("type")
                    if bt == "thinking":
                        th = (b.get("thinking") or "").strip()
                        if th:
                            cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": th[:1200]}})
                    elif bt == "toolCall":
                        if b.get("name") == "subagent" and isinstance(b.get("id"), str):
                            source["calls"].append(b["id"])
                        record_call(cur, pending, b.get("id"), b.get("name", "tool"), b.get("arguments"))
                    elif bt == "text":
                        txt = (b.get("text") or "").strip()
                        if txt:
                            cur["raw_blocks"].append({"kind": "markdown", "text": txt})
                if msg.get("stopReason") == "error":
                    notice(cur, "Provider error", msg.get("errorMessage"), failed=True)
                elif msg.get("stopReason") == "aborted":
                    notice(cur, "Turn interrupted")
    finalize_assistant(turns, cur)
    for key in ("calls", "runs"):
        source[key] = list(dict.fromkeys(source[key]))[-48:]
    disp_model = f"{model} • {thinking_lvl}" if (model and thinking_lvl) else model
    title = next((t["text"][:48] for t in turns if t["role"] == "user" and t.get("text")), sid[:12])
    return {
        "ok": True, "unchanged": False, "agent": "pi",
        "progressSource": source, "legacyGoal": legacy_goal, "syncMembers": sync_members[-32:], **pi_progress(sid, source),
        "sessionId": sid, "title": title, "model": disp_model, "modelId": model, "provider": provider,
        "thinkingLevel": thinking_lvl, "context": None,
        "rev": rev, "historyRev": history, "candidates": cands, **history_page(turns),
    }

# ---------------- CODEX ----------------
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

def codex_records(stream):
    # Codex can log a prompt as event_msg, response_item or both, with generated
    # context sharing the response's turn_id. Reconcile only this input batch.
    batch = []
    def flush():
        events, native, skip, paired_turns = {}, {}, set(), set()
        for index, (row, text, _, _) in enumerate(batch):
            if row["type"] == "event_msg" and row["payload"].get("type") == "item_completed" and text is not None:
                native.setdefault(text.strip(), []).append(index)
        for index, (row, text, _, _) in enumerate(batch):
            if row["type"] == "event_msg" and text is not None:
                if row["payload"].get("type") == "user_message" and native.get(text.strip()):
                    match = native[text.strip()].pop(0)
                    batch[match][3] = max(batch[match][3], batch[index][3])
                    skip.add(index)
                    continue
                events.setdefault(text.strip(), []).append(index)
        for index, (row, text, turn_id, media) in enumerate(batch):
            if text is None or row["type"] != "response_item" or not events.get(text.strip()):
                continue
            match = events[text.strip()].pop(0)
            batch[match][3] = max(batch[match][3], media)
            skip.add(index)
            if turn_id:
                paired_turns.add(turn_id)
        for index, (row, text, turn_id, media) in enumerate(batch):
            if index in skip or (row["type"] == "response_item" and turn_id and turn_id in paired_turns):
                continue
            if text is not None:
                row = {**row, "type": "visible_user", "text": text if text.strip() else "", "attachments": media}
            yield row
        batch.clear()

    for line in stream:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or not isinstance(row.get("payload"), dict):
            continue
        kind, payload = row.get("type"), row["payload"]
        pt = payload.get("type")
        item = payload.get("item")
        if kind == "event_msg" and pt == "item_completed" and isinstance(item, dict) and item.get("type") == "UserMessage":
            content = [b for b in item.get("content") or [] if isinstance(b, dict)]
            text = "\n".join(b["text"] for b in content if b.get("type") == "text" and isinstance(b.get("text"), str))
            media = sum(b.get("type") in ("image", "local_image", "localImage") for b in content)
            batch.append([row, text, None, media])
        elif kind == "event_msg" and pt == "user_message":
            text = payload.get("message") or ""
            if isinstance(text, str):
                media = len(payload.get("images") or []) + len(payload.get("local_images") or [])
                batch.append([row, text, None, media])
        elif kind == "response_item" and pt == "message" and payload.get("role") == "user":
            blocks = [b for b in payload.get("content") or [] if isinstance(b, dict)]
            texts = [b["text"] for b in blocks if b.get("type") in ("input_text", "text") and isinstance(b.get("text"), str)]
            text = "\n".join(t for t in texts if t.strip() and not t.lstrip().startswith(CODEX_SKIP_PREFIXES))
            media = sum(b.get("type") in ("input_image", "image") for b in blocks)
            meta = payload.get("internal_chat_message_metadata_passthrough")
            batch.append([row, text, meta.get("turn_id") if isinstance(meta, dict) else None, media])
        elif kind == "response_item" or pt in ("thread_rolled_back", "turn_aborted", "error", "task_started", "turn_started"):
            yield from flush()
            yield row
        elif batch:
            batch.append([row, None, None, 0])
        else:
            yield row
    yield from flush()

@contextmanager
def codex_stream(path):
    if not path.endswith(".zst"):
        with open(path, "rb") as stream:
            yield stream
        return
    try:
        from compression import zstd
    except ImportError:
        command = shutil.which("zstd")
        if not command:
            raise OSError("Compressed Codex history needs Python 3.14+ or zstd")
        with subprocess.Popen([command, "-dc", "--", path], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as child:
            try:
                yield child.stdout
            finally:
                child.stdout.close()
                if child.poll() is None:
                    child.terminate()
    else:
        with zstd.open(path, "rb") as stream:
            yield stream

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
        if not isinstance(uid, str) or not re.fullmatch(r"[0-9a-fA-F-]{36}", uid) or type(stop) is not int or stop < 0:
            return None
        if not stop:
            break
        matches = []
        for root in (os.path.join(base, "*", "*", "*"), os.path.join(os.path.dirname(base), "archived_sessions")):
            for separator in ("-", "_"):
                stem = os.path.join(root, "rollout-*" + separator + uid + ".jsonl")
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
        if not db.is_file():
            return []
        try:
            with sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.15) as conn:
                return list(conn.execute(sql, (thread,)))
        except (OSError, sqlite3.Error):
            return []
    for objective, status, budget, used in read("goals_1.sqlite", "SELECT objective,status,token_budget,tokens_used FROM thread_goals WHERE thread_id=?"):
        goal = {"objective": short(objective, 800), "status": status, "tasks": [], "total": 0,
                "usage": f"{used:,} / {budget:,} tokens" if isinstance(budget, int) and isinstance(used, int) else ""}
    for nick, role, state in read("state_5.sqlite", """SELECT t.agent_nickname,t.agent_role,e.status
            FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id
            WHERE e.parent_thread_id=? ORDER BY t.updated_at DESC LIMIT 48"""):
        members.append({"name": short(nick or role or "Subagent"), "detail": short(role), "status": state})
    return {"goal": goal, "members": members}

def run_codex():
    base = os.path.join(profile_setting("CODEX_HOME") or os.path.join(profile_home(), ".codex"), "sessions")
    # A new CLI may hold its writer lock before its first rollout is written.
    # In that interval a more recently modified sibling transcript belongs to another tab.
    owned, open_files = set(), set()
    if PID:
        for fd in glob.glob(f"/proc/{PID}/fd/*"):
            try:
                target = os.readlink(fd)
            except OSError:
                continue
            lock = re.fullmatch(r"(.+)/thread-writer-locks/([a-fA-F0-9-]{36})\.lock", target)
            if lock:
                owned.add(lock.group(2))
                base = os.path.join(lock.group(1), "sessions")
            else:
                rollout = re.search(r"/rollout-[^/]+-([a-fA-F0-9-]{36})(?:_[a-fA-F0-9-]{36})?\.jsonl$", target)
                if rollout and os.path.isfile(target):
                    owned.add(rollout.group(1))
                    open_files.add(target)
    pattern = os.path.join(base, "*/*/*/rollout-")
    if open_files:
        files = list(open_files)
    elif owned:
        files = []
        for uid in owned:
            # The thread row names the active incarnation after a rewind.
            db = Path(base).parent / "state_5.sqlite"
            active_path = None
            if db.is_file():
                try:
                    with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True) as con:
                        row = con.execute("SELECT rollout_path FROM threads WHERE id=?", (uid,)).fetchone()
                    if row and row[0] and os.path.isfile(row[0]) and os.path.basename(row[0]).endswith((".jsonl", ".jsonl.zst")):
                        active_path = row[0]
                except (OSError, sqlite3.Error, ValueError):
                    pass
            rollouts = [pattern + "*-" + uid + tail + ".jsonl" for tail in ("", "_*")]
            files.extend([active_path] if active_path else
                         [p for stem in rollouts for p in (glob.glob(stem) or glob.glob(stem + ".zst"))])
    else:
        files = glob.glob(pattern + "*.jsonl") + glob.glob(pattern + "*.jsonl.zst")
    all_p = paths_after_reset(files, os.path.basename)
    all_p.sort(key=os.path.getmtime, reverse=True)
    if not all_p:
        return {"ok": False, "noSession": True, "error": "no codex sessions"}

    matched = []
    compression_error = None
    recent = all_p[:40]
    if LAUNCH_ID and not RESET_AT and not owned:
        recent.extend(p for p in all_p[40:] if codex_thread_id(os.path.basename(p)) == LAUNCH_ID)
    for p in recent:
        try:
            with codex_stream(p) as f:
                first = json.loads(f.readline())
            if RESET_AT:
                started = first.get("timestamp") or first.get("payload", {}).get("timestamp")
                if started:
                    started_ms = datetime.datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp() * 1000
                    if started_ms < RESET_AT:
                        continue
            meta = first.get("payload", {})
            if (isinstance(meta.get("source"), dict) and "subagent" in meta["source"]) or meta.get("thread_source") == "subagent":
                continue
            scwd = meta.get("cwd")
            exact_launch = LAUNCH_ID and not RESET_AT and meta.get("id", meta.get("session_id")) == LAUNCH_ID and codex_thread_id(os.path.basename(p)) == LAUNCH_ID
            if owned or exact_launch or not CWD or (scwd and os.path.normcase(os.path.normpath(scwd)) == os.path.normcase(CWD)):
                matched.append(p)
        except OSError as error:
            if p.endswith(".zst"):
                compression_error = str(error)
            continue
        except (ValueError, TypeError, AttributeError):
            continue
    paths = matched
    if not paths:
        if compression_error:
            return {"ok": False, "error": compression_error}
        return {"ok": False, "noSession": True, "error": "no codex sessions"}
    cands = [{"id": os.path.basename(p), "title": os.path.basename(p)[-18:-6], "updated": int(os.path.getmtime(p))} for p in paths[:8]]
    if SEL_ID:
        path = next((p for p in paths if os.path.basename(p) == SEL_ID), None)
    elif owned:
        path = pick_by_fingerprint(paths, require_match=len(paths) > 1)
    else:
        path = launch_match(paths, lambda p: codex_thread_id(os.path.basename(p)), require_match=len(paths) > 1)
    if not path or (not owned and is_fresh_stale(os.path.getmtime(path), path)):
        return {"ok": False, "noSession": True, "error": "no active codex session"}

    sid = os.path.basename(path)
    segments = codex_input_segments(base, path)
    if segments is None:
        return {"ok": False, "noSession": True, "error": "codex rewind history unavailable"}
    rev = hashlib.sha256(json.dumps([(history_revision(p), n) for p, n in segments]).encode()).hexdigest()
    progress = codex_progress(Path(base).parent, codex_thread_id(sid))
    if PREV_REV == rev:
        return {"ok": True, "progress": progress, "unchanged": True, "rev": rev, "sessionId": sid}

    turns = []
    cur = None
    model = None
    context = None
    pending = {}
    finished = set()
    for o in codex_records(itertools.chain.from_iterable(codex_lines(p, n) for p, n in segments)):
        t = o.get("type")
        p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
        pt = p.get("type")
        if t == "visible_user":
            if o["text"] or o["attachments"]:
                finalize_assistant(turns, cur)
                cur = None
                turns.append({"id": f"u-{len(turns)}", "role": "user", "text": o["text"],
                              "attachments": o["attachments"], "timestamp": o.get("timestamp")})
        elif t == "turn_context" and p.get("model"):
            model = p["model"]
        elif t == "event_msg" and pt == "thread_rolled_back":
            count = p.get("num_turns")
            if type(count) is int and count > 0:
                users = [i for i, row in enumerate(turns) if row["role"] == "user"]
                if users:
                    del turns[users[-min(count, len(users))]:]
                    cur = None
                    pending.clear()
                    finished.clear()
                    context = None
        elif t == "event_msg" and pt == "model_reroute" and isinstance(p.get("to_model"), str):
            model = p["to_model"]
            cur = ensure_assistant(cur, model, o.get("timestamp"))
        elif t == "event_msg" and pt in ("error", "turn_aborted", "context_compacted"):
            cur = ensure_assistant(cur, model, o.get("timestamp"))
            notice(cur, {"error": "Provider error", "turn_aborted": "Turn interrupted",
                         "context_compacted": "Context compacted"}[pt], p.get("message"), failed=pt == "error")
        elif t == "event_msg" and pt == "item_completed" and isinstance(p.get("item"), dict):
            native = p["item"]
            call_id = native.get("id")
            if native.get("type") not in ("CommandExecution", "FileChange") or not isinstance(call_id, str):
                continue
            cur = ensure_assistant(cur, model, o.get("timestamp"))
            item = pending.get(call_id)
            if native["type"] == "CommandExecution":
                command = native.get("command") or []
                command = " ".join(command) if isinstance(command, list) else command
                if item is None:
                    item = record_call(cur, pending, call_id, "exec_command", {"cmd": command})
                output = native.get("aggregated_output")
            else:
                if item is None:
                    files = list(native.get("changes") or {})
                    item = record_call(cur, pending, call_id, "apply_patch", {"files": files})
                    item["category"] = "edit"
                output = "\n".join(v for v in (native.get("stdout"), native.get("stderr")) if isinstance(v, str) and v)
            state = native.get("status")
            status = "interrupted" if state in ("cancelled", "interrupted") else (
                "failed" if state in ("failed", "declined") or native.get("exit_code") not in (None, 0) else "completed")
            attach_result(item, output, status)
            finished.add(call_id)
        elif t == "event_msg" and pt == "token_count":
            u = (p.get("info") or {}).get("total_token_usage") or {}
            if u.get("total_tokens"):
                context = f"{u['total_tokens'] // 1000}K tokens total"
        elif t == "response_item":
            if pt == "message":
                role = p.get("role")
                blocks = p.get("content") or []
                if role == "assistant":
                    cur = ensure_assistant(cur, model, o.get("timestamp"))
                    for b in blocks:
                        if isinstance(b, dict) and b.get("type") in ("output_text", "text"):
                            txt = (b.get("text") or "").strip()
                            if txt:
                                cur["raw_blocks"].append({"kind": "markdown", "text": txt})
            elif pt in ("custom_tool_call", "function_call", "web_search_call"):
                cur = ensure_assistant(cur, model, o.get("timestamp"))
                arg = p.get("input") or p.get("arguments") or p.get("action")
                call_id = p.get("call_id")
                if call_id in finished:
                    # Completion can precede the raw call; retain its outcome
                    # while enriching the existing item with the requested patch.
                    pending[call_id].update(tool_activity(p.get("name", pt), arg))
                else:
                    record_call(cur, pending, call_id, p.get("name", pt), arg)
            elif pt in ("function_call_output", "custom_tool_call_output"):
                call_id = p.get("call_id")
                if call_id not in finished:
                    attach_result(pending.get(call_id), p.get("output"))
            elif pt == "reasoning":
                cur = ensure_assistant(cur, model, o.get("timestamp"))
                summary = "\n".join(s.get("text", "") for s in (p.get("summary") or []) if isinstance(s, dict) and s.get("text")).strip()
                if summary:
                    cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": summary[:1200]}})
    finalize_assistant(turns, cur)
    title = next((t["text"][:48] for t in turns if t["role"] == "user" and t.get("text")), sid[:12])
    return {
        "ok": True, "unchanged": False, "agent": "codex", "progress": progress,
        "sessionId": sid, "title": title, "model": model, "context": context,
        "rev": rev, "candidates": cands, **history_page(turns),
    }

# ---------------- OPENCODE ----------------
def opencode_user(mid, ts, data, parts, v2):
    if v2:
        text = data.get("text") or ""
        files = data.get("files") or []
    else:
        visible = [p for p in parts if not p.get("synthetic") and not p.get("ignored")]
        text = "\n".join(p["text"] for p in visible if p.get("type") == "text" and isinstance(p.get("text"), str))
        files = [p for p in visible if p.get("type") == "file"]
    if text.strip() or files:
        return {"id": "u-" + mid, "role": "user", "text": text.strip(), "attachments": len(files), "timestamp": ts}

def run_opencode():
    data_home = profile_setting("XDG_DATA_HOME") or os.path.join(profile_home(), ".local", "share")
    database = profile_setting("OPENCODE_DB") or "opencode.db"
    db = os.path.join(data_home, "opencode", database)
    if database == ":memory:" or not os.path.isfile(db):
        return {"ok": False, "noSession": True, "error": "no on-disk opencode session"}
    # Stamp before starting the snapshot: a write racing the read causes a refresh next poll.
    stamp = history_revision(db)
    try:
        stamp += ":" + rev_for_file(db + "-wal")
    except FileNotFoundError:
        pass
    con = sqlite3.connect(Path(db).resolve().as_uri() + "?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=500")
    con.execute("BEGIN")
    tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    sessions = []
    launch_session = REQ.get("openCodeLaunchSession") if not RESET_AT else None
    for table, required in (("session_v2", {"session_v2", "session_message"}), ("session", {"session", "message", "part"})):
        if not required <= tables:
            continue
        columns = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        optional = ", ".join(k if k in columns else f"NULL AS {k}" for k in ("model", "tokens_input", "cost", "revert"))
        conditions, args = [], []
        if table == "session" and {"session_v2", "session_message"} <= tables:
            # A migrated session may still have a legacy copy from before an undo.
            conditions.append("NOT EXISTS (SELECT 1 FROM session_v2 WHERE session_v2.id=session.id)")
        if CWD:
            conditions.append("rtrim(directory, '/')=rtrim(?, '/') AND directory<>''")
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
        sessions.extend((table == "session_v2", r) for r in con.execute(query, args)
                        if after_reset(r["id"], r["time_updated"] or 0))
    sessions.sort(key=lambda s: s[1]["time_updated"] or 0, reverse=True)
    if not sessions:
        return {"ok": False, "noSession": True, "error": "no opencode sessions"}

    def visible_history(candidate):
        v2, row = candidate
        sid = row["id"]
        if row["revert"]:
            try:
                marker = json.loads(row["revert"])
            except (ValueError, TypeError):
                marker = None
            mid = marker.get("messageID") if isinstance(marker, dict) else None
            if isinstance(mid, str) and mid:
                # Staging /undo leaves the messages on disk for /redo. Look up
                # the actual position: native IDs or equal timestamps alone do
                # not define the display order.
                table, order = ("session_message", "seq") if v2 else ("message", "time_created,id")
                boundary = con.execute(f"SELECT {order} FROM {table} WHERE session_id=? AND id=?", (sid, mid)).fetchone()
                if boundary is not None:
                    return ("session_id=? AND seq < ?" if v2 else "session_id=? AND (time_created,id) < (?,?)",
                            (sid, *boundary))
        return "session_id=?", (sid,)

    def score(candidate):
        if not FPS:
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
            recent_parts = con.execute(f"""SELECT p.data FROM session_part AS p JOIN
                (SELECT id, seq FROM session_message WHERE {where} ORDER BY seq DESC LIMIT 6) AS m
                ON p.message_id=m.id WHERE p.session_id=? ORDER BY m.seq DESC, p.ordinal DESC LIMIT 24""",
                (*args, row["id"]))
            text += "\n" + "\n".join(p[0] for p in recent_parts)
        return sum(fp in text for fp in FPS)

    if len(sessions) == 1 and (not launch_session or sessions[0][1]["id"] == launch_session):
        chosen = sessions[0]
    else:
        ranked = [(score(s), s) for s in sessions]
        best = max(n for n, _ in ranked)
        matched = [s for n, s in ranked if n == best] if best else [
            s for s in sessions if not FPS and s[1]["id"] == launch_session]
        if len(matched) != 1:
            return {"ok": False, "noSession": True, "error": "no matching opencode session"}
        chosen = matched[0]

    use_v2, session = chosen
    sid, title = session["id"], session["title"]
    if CREATED_MS and not IS_RESUMED and sid != launch_session and (session["time_updated"] or 0) < int(CREATED_MS) - 5000 and not score(chosen):
        return {"ok": False, "noSession": True, "error": "stale opencode session"}
    rev = f"{sid}:{use_v2}:{stamp}"
    if PREV_REV == rev:
        return {"ok": True, "unchanged": True, "rev": rev, "sessionId": sid}
    cands = [{"id": r["id"], "title": r["title"] or r["id"][:12], "updated": int((r["time_updated"] or 0) / 1000)}
             for _, r in sessions[:8]]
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
    visible, visible_params = visible_history(chosen)
    def rows(descending, users_only=False):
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
            types = "('user')" if users_only else "('user','assistant','compaction')"
            sql = f"SELECT id, type, time_created, data FROM session_message WHERE {visible} AND type IN {types}{start} ORDER BY seq {direction}"
        else:
            sql = f"SELECT id, time_created, data FROM message WHERE {visible}{start} ORDER BY time_created {direction}, id {direction}"
        for row in con.execute(sql, params):
            try:
                data = json.loads(row["data"])
                if not isinstance(data, dict):
                    continue
                kind = row["type"] if use_v2 else data.get("role")
                if users_only and kind != "user":
                    continue
                if use_v2:
                    parts = data.get("content") or []
                    if kind == "assistant" and "session_part" in tables:
                        stored = con.execute(
                            "SELECT data FROM session_part WHERE message_id=? AND session_id=? ORDER BY ordinal",
                            (row["id"], sid))
                        # Current OpenCode writes streaming blocks separately. Older
                        # messages can still contain the entire ordered content inline.
                        parts = [json.loads(p[0]) for p in stored] or parts
                else:
                    parts = [json.loads(p[0]) for p in con.execute(
                        "SELECT data FROM part WHERE message_id=? ORDER BY time_created, id", (row["id"],))]
                parts = [p for p in parts if isinstance(p, dict)]
                user = opencode_user(row["id"], row["time_created"], data, parts, use_v2) if kind == "user" else None
            except (ValueError, TypeError):
                continue
            yield row["id"], row["time_created"], kind, data, parts, user

    recent = []
    users = 0
    for entry in rows(not OUTPUT_PAGE):
        if OUTPUT_PAGE and entry[-1]:
            break
        recent.append(entry)
        if entry[-1]:
            users += 1
            if users > MAX_TURNS and not REQ.get("searchHistory"):
                break
    turns, cur = [], None
    for mid, ts, kind, data, parts, user in recent if OUTPUT_PAGE else reversed(recent):
        if user:
            finalize_assistant(turns, cur)
            turns.append(user)
            cur = None
            continue
        compact = kind == "compaction" or any(p.get("type") == "compaction" for p in parts)
        if kind != "assistant" and not compact:
            continue
        if data.get("summary") is True:  # Legacy assistant summary following a compaction marker.
            continue
        native_model = data.get("model")
        mid_model = native_model.get("id") if isinstance(native_model, dict) else data.get("modelID")
        cur = ensure_assistant(cur, mid_model or model, ts)
        cur.setdefault("id", "a-" + mid)
        if compact:
            notice(cur, "Context compacted" if data.get("status") != "failed" else "Compaction failed",
                   data.get("summary"), failed=data.get("status") == "failed")
            continue
        for b in parts:
            if b.get("ignored") or b.get("synthetic"):
                continue
            bt = b.get("type")
            if bt == "reasoning" and (b.get("text") or "").strip():
                cur["raw_blocks"].append({"kind": "activity", "item": {"kind": "thinking", "title": "Thought", "detail": b["text"].strip()[:1200]}})
            elif bt == "tool":
                cur["raw_blocks"].append(opencode_activity(b))
            elif bt == "text" and (b.get("text") or "").strip():
                cur["raw_blocks"].append({"kind": "markdown", "text": b["text"].strip()})
        err = data.get("error")
        if isinstance(err, dict):
            detail = err.get("message") or (err.get("data") or {}).get("message")
            if err.get("type") == "aborted" or err.get("name") == "MessageAbortedError":
                notice(cur, "Turn interrupted")
            else:
                notice(cur, "Provider error", detail, failed=True)
    finalize_assistant(turns, cur)
    first = next((entry[-1] for entry in rows(False, True) if entry[-1]), None) if users > MAX_TURNS and not REQ.get("searchHistory") else None
    return {
        "ok": True, "unchanged": False, "agent": "opencode", "sessionId": sid,
        "title": title or next((t["text"][:64] for t in turns if t["role"] == "user"), None),
        "model": model, "provider": provider, "context": context,
        "rev": rev, "candidates": cands, **history_page(turns, first),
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
    # Some CLIs truncate UTF-16 by code unit. One orphan in a saved
    # string must not make the entire UTF-8 response unreadable.
    print(re.sub(r"[\ud800-\udfff]", "\ufffd", json.dumps(value, ensure_ascii=False)))

try:
    fn = DISPATCH.get(AGENT)
    if not fn:
        emit({"ok": False, "error": f"unsupported agent: {AGENT}"})
    else:
        result = fn()
        if OUTPUT_PAGE:
            page = result.get("outputPage") if result.get("sessionId") == OUTPUT_PAGE.get("sessionId") else None
            result = ({"ok": True, "sessionId": result["sessionId"], "outputPage": page} if page else
                      {"ok": False, "error": "This saved output changed or is unavailable."})
        elif result.get("ok") and (not result.get("unchanged") or REQ.get("verifyProject")) and not REQ.get("searchHistory") and os.path.isabs(CWD):
            # Resolve this on the provider's machine. Linked and nested Git
            # worktrees each have their own .git entry, including gitfiles.
            try:
                folder = Path(CWD).resolve(strict=True)
                root = next((p for p in (folder, *folder.parents) if (p / ".git").exists()), folder)
                result["worktreeRoot"] = os.path.normcase(str(root))
            except (OSError, RuntimeError):
                pass
        emit(result)
except Exception as e:
    emit({"ok": False, "error": str(e)})
`;

const runPython = pythonHelper("sessions", SESSION_EXTRACTOR_PY, 8000);

// Herdr transports the request as a single command-line argument. Never pass
// the full screen: 32 normalized fragments of at most 80 UTF-16 units leave
// room for metadata even after JSON quoting on Windows.
export function piScreenSamples(text) {
  const unique = new Set();
  const lines = (text || "").slice(-32768).split("\n");
  for (let i = lines.length - 1; i >= 0 && unique.size < 32; i--) {
    const sample = lines[i].toLowerCase().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 80)
      .replace(/[\uD800-\uDBFF]$/, "");
    if (sample.length >= 18) unique.add(sample);
  }
  return [...unique];
}

/** Fetches structured session history on the terminal's own machine. */
export async function fetchAgentSession(target, opts = {}) {
  const agent = opts.agent ?? detectFirstClassAgent(target, opts.termMeta);
  if (!agent) return { ok: false, error: "not a first-class agent" };

  const machine = target?.address?.includes("/") ? target.address.split("/")[0] : null;
  const payload = {
    agent,
    cwd: opts.cwd || target?.cwd || "",
    pid: opts.pid ?? null,
    conversationHint: opts.conversationHint ?? null,
    fingerprint: opts.fingerprint ?? [],
    piScreen: agent === "pi" ? piScreenSamples(opts.screenText) : undefined,
    ...launchSessionOptions(agent, opts.termMeta?.fgArgv),
    piLaunchCwd: agent === "pi" ? opts.termMeta?.launchCwd : undefined,
    copilotLaunchCwd: agent === "copilot" ? opts.termMeta?.launchCwd : undefined,
    selectedSessionId: opts.selectedSessionId ?? null,
    lastResolvedSession: opts.lastResolvedSession ?? null,
    progressSource: agent === "pi" ? opts.progressSource : undefined,
    progressRev: agent === "pi" ? opts.progressRev : undefined,
    prevRev: opts.prevRev ?? null,
    maxTurns: opts.maxTurns ?? 40,
    searchHistory: opts.searchHistory,
    outputPage: opts.outputPage,
    verifyProject: opts.verifyProject || undefined,
    createdMs: opts.createdMs ?? null,
    resetAt: opts.resetAt ?? null,
    clearedSessions: opts.clearedSessions ?? [],
  };

  try {
    const res = await runPython(payload, machine);
    if (res.code !== 0) {
      return { ok: false, error: (res.stderr || res.stdout || `python exited ${res.code}`).trim() };
    }
    return JSON.parse(res.stdout);
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}
