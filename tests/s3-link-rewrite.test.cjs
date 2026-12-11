/*
 * End-to-end through the real imageTagProcessor / replaceAsync with a mocked
 * "obsidian" module: remote image -> S3 upload -> note link rewritten, plus the
 * fallbacks (S3 off, rule miss, upload failure, missing secret, own S3 urls).
 */
const { execSync } = require("child_process");
const path = require("path");
const crypto = require("crypto");
const Module = require("module");
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert");

const root = path.join(__dirname, "..");
try {
  //upstream sources have loose typings: emit even with type errors
  execSync(
    "npx tsc src/contentProcessor.ts --outDir tests/.build/cp --module commonjs --target es2020 --lib es2021,dom --skipLibCheck --esModuleInterop --baseUrl .",
    { cwd: root, stdio: "pipe" }
  );
} catch (e) {
  //type errors are expected; the js is still emitted
}

// ---- mocked obsidian ----
let httpHandler = null;
const requests = [];
const obsidianMock = {
  requestUrl: async (p) => {
    requests.push(p);
    return httpHandler(p);
  },
  Notice: class {
    constructor(msg) {
      obsidianMock.notices.push(String(msg));
    }
    setMessage() {}
    hide() {}
  },
  notices: [],
  moment: () => ({ format: () => "2026 12 11" }),
  getLanguage: () => "en",
  Platform: { isMobile: false },
  htmlToMarkdown: (s) => s,
  TFile: class {},
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "obsidian") return "obsidian-mock";
  if (request === "src/utils") return origResolve.call(this, path.join(root, "tests/.build/cp/utils.js"), ...rest);
  return origResolve.call(this, request, ...rest);
};
require.cache["obsidian-mock"] = { id: "obsidian-mock", filename: "obsidian-mock", loaded: true, exports: obsidianMock };
globalThis.window = globalThis;
globalThis.require = require;

const { imageTagProcessor } = require("./.build/cp/contentProcessor.js");
const { replaceAsync } = require("./.build/cp/utils.js");
const { MD_SEARCH_PATTERN, DEFAULT_SETTINGS } = require("./.build/cp/config.js");
const S3D = require("./.build/cp/s3/s3Destination.js");

// 1x1 png
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
const PNG_AB = PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
const PNG_SHA = crypto.createHash("sha256").update(PNG).digest("hex");

let store, failPut, secrets, created;

function s3Handler(p) {
  const key = new URL(p.url).pathname;
  assert.ok(String(p.headers.authorization).startsWith("AWS4-HMAC-SHA256"));
  if (p.method === "HEAD") {
    const o = store.get(key);
    return o
      ? { status: 200, headers: { "content-length": String(o.body.byteLength), "x-amz-meta-sha256": o.meta } }
      : { status: 404, headers: {} };
  }
  if (p.method === "PUT") {
    if (failPut) return { status: 403, headers: {}, text: "<Error><Code>AccessDenied</Code></Error>" };
    store.set(key, { body: p.body, meta: p.headers["x-amz-meta-sha256"], ct: p.contentType });
    return { status: 200, headers: {} };
  }
  return { status: 405, headers: {} };
}

function makePlugin() {
  return {
    app: {
      secretStorage: {
        getSecret: (id) => secrets[id] ?? null,
        setSecret: (id, v) => (secrets[id] = v),
      },
      vault: {
        getConfig: () => undefined,
        getName: () => "throwaway",
        createBinary: async (p, data) => created.push(p),
        adapter: { exists: async () => false, stat: async () => null },
      },
    },
    ensureFolderExists: async () => {},
  };
}

function settings(over = {}) {
  return {
    ...DEFAULT_SETTINGS,
    tryCount: 1,
    s3Enabled: true,
    s3Endpoint: "http://192.168.1.10:3900",
    s3Region: "garage",
    s3Bucket: "test-bucket",
    s3AccessKeyId: "GKtest",
    s3PublicUrlBase: "https://img.example.com/",
    s3FolderRules: "PAN/Old => local\nPAN",
    ...over,
  };
}

const note = (p) => ({
  path: p,
  basename: path.basename(p, ".md"),
  parent: { path: path.dirname(p) },
});

async function run(text, s, notePath = "PAN/Day 1.md") {
  const processor = imageTagProcessor(makePlugin(), note(notePath), s, false, "");
  return replaceAsync(text, MD_SEARCH_PATTERN, processor);
}

beforeEach(() => {
  store = new Map();
  failPut = false;
  secrets = { "local-images-plus-s3-secret-key": "test-secret" };
  created = [];
  requests.length = 0;
  obsidianMock.notices.length = 0;
  S3D.resetMissingCredentialsNotice();
  httpHandler = (p) => {
    if (p.url.startsWith("https://remote.example/")) {
      return { status: 200, headers: {}, arrayBuffer: PNG_AB };
    }
    return s3Handler(p);
  };
});

const NOTE = "Intro\n![diagram](https://remote.example/pics/diagram.png)\nEnd\n";

describe("S3 destination link rewrite", () => {
  test("uploads and rewrites the link to the public url", async () => {
    const [out, failed] = await run(NOTE, settings());
    assert.strictEqual(failed, false);
    assert.strictEqual(
      out,
      `Intro\n![diagram](https://img.example.com/${PNG_SHA}.png)\nEnd\n`
    );
    assert.deepStrictEqual(created, []);
    const obj = store.get(`/test-bucket/${PNG_SHA}.png`);
    assert.ok(obj);
    assert.strictEqual(obj.ct, "image/png");
    //the secret is never sent anywhere
    assert.ok(!JSON.stringify(requests).includes("test-secret"));
  });

  test("second note with the same image: no second upload", async () => {
    await run(NOTE, settings());
    requests.length = 0;
    const [out] = await run(NOTE, settings(), "PAN/Day 2.md");
    assert.ok(out.includes(`https://img.example.com/${PNG_SHA}.png`));
    assert.deepStrictEqual(
      requests.filter((r) => r.url.startsWith("http://192.168.1.10")).map((r) => r.method),
      ["HEAD"]
    );
  });

  test("links already pointing at the bucket are left alone", async () => {
    const text = `![x](https://img.example.com/${PNG_SHA}.png)\n`;
    const [out, failed] = await run(text, settings());
    assert.strictEqual(out, text);
    assert.strictEqual(failed, false);
    assert.strictEqual(requests.length, 0);
  });

  test("links under an 'already stored' url prefix are left alone", async () => {
    const text = `![x](https://other-bucket.example.net/${PNG_SHA}.png)\n`;
    const [out, failed] = await run(
      text,
      settings({ s3KnownUrlBases: "https://other-bucket.example.net/" })
    );
    assert.strictEqual(out, text);
    assert.strictEqual(failed, false);
    assert.strictEqual(requests.length, 0);
    assert.strictEqual(created.length, 0);
  });

  test("S3 disabled: unchanged upstream behaviour (saved into the vault)", async () => {
    const [out] = await run(NOTE, settings({ s3Enabled: false }));
    assert.strictEqual(created.length, 1);
    assert.match(out, /!\[\[PAN\/[0-9a-f]{32}_MD5\.png\]\]/);
    assert.strictEqual(store.size, 0);
  });

  test("folder rules: '=> local' and unmatched folders save into the vault", async () => {
    await run(NOTE, settings(), "PAN/Old/x.md");
    await run(NOTE, settings(), "Other/x.md");
    assert.strictEqual(created.length, 2);
    assert.strictEqual(store.size, 0);
  });

  test("upload failure, fallback 'local': saved into the vault, link not lost", async () => {
    failPut = true;
    const [out] = await run(NOTE, settings());
    assert.strictEqual(created.length, 1);
    assert.match(out, /!\[\[PAN\/[0-9a-f]{32}_MD5\.png\]\]/);
    assert.ok(obsidianMock.notices.some((n) => n.includes("HTTP 403 AccessDenied")));
  });

  test("upload failure, fallback 'keep': link left untouched", async () => {
    failPut = true;
    const [out, failed] = await run(NOTE, settings({ s3OnFailure: "keep" }));
    assert.strictEqual(out, NOTE);
    assert.strictEqual(failed, true);
    assert.strictEqual(created.length, 0);
  });

  test("no secret on this device, fallback 'local': saved locally, one notice", async () => {
    secrets = {};
    const TWO = NOTE + "![b](https://remote.example/pics/other.png)\n";
    await run(TWO, settings());
    await run(NOTE, settings(), "PAN/Day 2.md");
    assert.strictEqual(created.length, 3); //every embed saved into the vault (mock adapter never dedupes)
    assert.strictEqual(store.size, 0);
    assert.strictEqual(
      requests.filter((r) => r.url.startsWith("http://192.168.1.10")).length,
      0
    );
    assert.strictEqual(
      obsidianMock.notices.filter((n) => n.includes("not set on this device")).length,
      1
    );
  });

  test("no secret on this device, fallback 'keep': no download, no write, link unchanged", async () => {
    secrets = {};
    const TWO = NOTE + "![b](https://remote.example/pics/other.png)\n";
    const s = settings({ s3OnFailure: "keep" });
    const [out, failed] = await run(TWO, s);
    const [out2] = await run(NOTE, s, "PAN/Day 2.md");
    assert.strictEqual(out, TWO);
    assert.strictEqual(out2, NOTE);
    assert.strictEqual(failed, false); //skipped, not a failed download
    assert.strictEqual(created.length, 0);
    assert.strictEqual(requests.length, 0); //nothing fetched, nothing sent to S3
    assert.strictEqual(
      obsidianMock.notices.filter((n) => n.includes("not set on this device")).length,
      1
    );
    assert.ok(obsidianMock.notices.some((n) => n.includes("left unchanged")));
  });

  test("no access key id counts as missing credentials too", async () => {
    const [out] = await run(NOTE, settings({ s3OnFailure: "keep", s3AccessKeyId: " " }));
    assert.strictEqual(out, NOTE);
    assert.strictEqual(requests.length, 0);
  });

  test("whole-note skip decision (used before html/svg conversion and downloads)", () => {
    const app = makePlugin().app;
    const keep = settings({ s3OnFailure: "keep", s3FolderRules: "" });
    assert.strictEqual(S3D.s3SkipNoteForMissingCredentials(app, keep, "Any/note.md"), false);
    secrets = {};
    assert.strictEqual(S3D.s3SkipNoteForMissingCredentials(app, keep, "Any/note.md"), true);
    //'local' failure mode keeps the classic behaviour
    assert.strictEqual(
      S3D.s3SkipNoteForMissingCredentials(app, settings({ s3FolderRules: "" }), "Any/note.md"),
      false
    );
    //notes routed to local by the rules are processed normally
    assert.strictEqual(
      S3D.s3SkipNoteForMissingCredentials(app, settings({ s3OnFailure: "keep" }), "PAN/Old/x.md"),
      false
    );
    //S3 off: never skipped
    assert.strictEqual(
      S3D.s3SkipNoteForMissingCredentials(app, settings({ s3Enabled: false, s3OnFailure: "keep" }), "PAN/x.md"),
      false
    );
  });

  test("frontmatter-style link and caption mode keep working", async () => {
    const [out] = await run(NOTE, settings({ saveSourceUrl: "link" }));
    assert.ok(out.includes("\n[Source](https://remote.example/pics/diagram.png)"));
  });
});
