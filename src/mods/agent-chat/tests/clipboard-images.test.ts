import assert from "node:assert/strict";
import test from "node:test";
import {
  captureClipboardImage,
  imageFile,
  imagePrompt,
  isPastedImage,
  pruneImages,
  removeImage,
  sentImages,
  thumbnail,
} from "../mods/agent-chat/chat/clipboard-images.ts";
import { ComposerState } from "../mods/agent-chat/chat/composer-state.ts";
import { required } from "./required.ts";

const first = { name: "pasted-1680516123000-f9as76dfs8k.png", width: 640, height: 400 };
const second = { ...first, name: "pasted-1680516123001-k8bd7kgr3kf.png" };
function memory() {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    key: (n: number) => Array.from(entries.keys())[n] ?? null,
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => entries.set(k, v),
    removeItem: (k: string) => entries.delete(k),
  };
}

await test("only clipboard files with valid dimensions and private cache names can be restored or removed", async () => {
  const removed: string[] = [];
  assert.ok(isPastedImage(first));
  assert.ok(isPastedImage({ ...first, preview: false }));
  assert.equal(imageFile("/home", first.name), "/home/cache/agent-chat/" + first.name);
  for (const name of [
    "",
    "../outside.png",
    "/foo/" + first.name,
    first.name + "\n",
    "pasted-1-file.png",
    first.name.replace(".png", "-thumb.png"),
  ]) {
    assert.ok(!isPastedImage({ ...first, name }));
    assert.throws(() => thumbnail(name));
    await assert.rejects(
      removeImage("/home", name, async (f) => {
        removed.push(f);
      }),
    );
  }
  for (const height of [0, -1, Number.NaN, Infinity, 0.4, "320"]) assert.ok(!isPastedImage({ ...first, height }));
  assert.deepEqual(removed, []);
});

await test("a Windows paste passes literal output paths and only returns dimensions to the view", async () => {
  const home = "C:\\QA\\O'Brien $App";
  const img = await captureClipboardImage(
    home,
    "windows",
    async (bin, args, opts) => {
      assert.equal(bin, "powershell.exe");
      assert.ok(args.includes("-STA"));
      assert.ok(!opts.on);
      const code = required(args.at(-1));
      assert.ok(code.includes("$path = 'C:\\QA\\O''Brien $App/cache/agent-chat/pasted-"));
      assert.ok(code.includes("-thumb.png'"));
      return { code: 0, stdout: "2400 1200\r\n" };
    },
    async () => assert.fail("discarded a valid image"),
  );
  assert.ok(isPastedImage(img));
  assert.deepEqual([img.width, img.height], [2400, 1200]);
});

await test("clipboard failures discard both partial files and keep diagnostic output out of the draft", async () => {
  for (const [code, stdout, error] of [
    [3, "", /No image/],
    [0, "", /Could not paste/],
    [0, "19 0", /Could not paste/],
    [0, "1 2 3", /Could not paste/],
    [4, "", /wl-paste/],
    [1, "2 4", /Could not paste/],
    [-1, "", /Could not paste/],
  ] as const) {
    const files: string[] = [];
    await assert.rejects(
      captureClipboardImage(
        "/home",
        "linux",
        async () => {
          if (code < 0) throw new Error("private clipboard data");
          return { code, stdout, stderr: "private clipboard data" };
        },
        async (path) => {
          files.push(path);
        },
      ),
      error,
    );
    assert.equal(files.length, 2);
    assert.equal(files[1], required(files[0]).replace(".png", "-thumb.png"));
  }
});

await test("Unix clipboard commands take paths as arguments, including when no thumbnailer is installed", async () => {
  const home = "/profile '$(echo hi)'";
  for (const platform of ["linux", "macos"]) {
    const img = await captureClipboardImage(
      home,
      platform,
      async (bin, args) => {
        assert.equal(bin, "sh");
        assert.ok(!required(args[1]).includes(home));
        assert.ok(required(args.at(-3)).startsWith(home + "/cache/agent-chat/"));
        assert.ok(required(args.at(-2)).endsWith("-thumb.png"));
        assert.equal(args.at(-1), platform);
        return { code: 0, stdout: "3200 1800 none\n" };
      },
      async () => assert.fail(),
    );
    assert.equal(img.preview, false);
  }
});

await test("only exact sent references become previews, leaving original message text and user-authored paths intact", () => {
  const disk = memory();
  const files = [
    { image: first, path: "/tmp/path with spaces/" + first.name },
    { image: second, path: "C:\\QA\\" + second.name },
  ];
  for (const agent of ["claude", "pi", "codex", "grok", "copilot", "opencode", null]) {
    for (const text of ["", "前半\n\n  後半\n", "@file.png", "Attached image: /home/photo.png"]) {
      const prompt = imagePrompt(disk, agent, text, files);
      assert.ok(prompt.startsWith(text));
      const refs = prompt.slice(text ? text.length + 2 : 0);
      if (agent === "claude") {
        assert.ok(refs.startsWith('@"' + files[0]?.path + '"'));
        assert.ok(prompt.endsWith("\n"));
      } else assert.ok(refs.startsWith("Attached image: " + files[0]?.path));
      assert.deepEqual(sentImages(disk, prompt), { text, images: [first, second] });
      if (!text) assert.deepEqual(sentImages(disk, prompt.trimEnd()), { text, images: [first, second] });
      for (const unrelated of [prompt.replace("/tmp/", "/other/"), "quoted\n" + refs, "@" + first.name]) {
        assert.deepEqual(sentImages(disk, unrelated), { text: unrelated, images: [] });
      }
      assert.deepEqual(sentImages(null, prompt), { text: prompt, images: [] });
    }
  }
  const full = {
    ...disk,
    setItem() {
      throw new Error("full");
    },
  };
  const message = imagePrompt(full, "pi", "test", [{ image: first, path: "/new/" + first.name }]);
  assert.equal(sentImages(full, message).text, message);
  disk.setItem("image.v1." + first.name, "{");
  assert.equal(sentImages(disk, message).text, message);
});

await test("only old sent files belonging to this view are pruned, keeping drafts and interrupted sends", async (t) => {
  const now = Number(first.name.slice(7, 20)) + 8 * 86400000;
  let time = now - 8 * 86400000;
  t.mock.method(Date, "now", () => time);
  const disk = memory();
  const pending = { ...first, name: "pasted-1680516123000-lz2864hjkt0.png" };
  const fresh = { ...first, name: "pasted-" + now + "-nnnn23456.png" };
  const stored = [first, second, pending, fresh];
  const draft = new ComposerState(disk);
  for (const image of stored) {
    if (image === fresh) time = now;
    imagePrompt(disk, "pi", "", [{ image, path: "/remote/" + image.name }]);
  }
  draft.saveMessage("t1", { value: "", range: null, images: [second] });
  draft.hold("t2", { value: "", range: null, images: [pending] });
  const removed: string[] = [];
  const fs = {
    exists: async (file: string) => !removed.includes(file),
    unlink: async (file: string) => {
      removed.push(file);
    },
  };
  await pruneImages("/home", disk, fs);
  assert.deepEqual(removed, [imageFile("/home", first.name), "/home/" + thumbnail(first.name)]);
  assert.equal(disk.getItem("image.v1." + first.name), null);
  assert.ok(disk.getItem("image.v1." + second.name));
});

await test("pruning retries a locked thumbnail and retires metadata when both files have disappeared", async (t) => {
  const disk = memory();
  const prompt = imagePrompt(disk, "codex", "", [{ image: first, path: "/remote/" + first.name }]);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 8 * 86400000);
  const thumb = "/home/" + thumbnail(first.name);
  const left = new Set([thumb]);
  let locked = true;
  const fs = {
    exists: async (file: string) => left.has(file),
    unlink: async (file: string) => {
      if (locked && file === thumb) throw new Error("busy");
      if (!left.delete(file)) throw new Error("absent");
    },
  };
  await pruneImages("/home", disk, fs);
  assert.deepEqual(sentImages(disk, prompt).images, [first]);
  locked = false;
  await pruneImages("/home", disk, fs);
  assert.equal(left.size, 0);
  assert.deepEqual(sentImages(disk, prompt), { text: prompt, images: [] });
});
