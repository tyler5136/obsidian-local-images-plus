/*
 * Optional S3 destination: folder rules, key naming, content types, urls,
 * and the upload/dedupe/verify flow against an in-memory S3 stub.
 */
const { execSync } = require("child_process");
const path = require("path");
const crypto = require("crypto");
const { test, describe } = require("node:test");
const assert = require("node:assert");

execSync(
  "npx tsc src/s3/s3Client.ts --outDir tests/.build/s3 --module commonjs --target es2020 --lib es2020,dom --skipLibCheck",
  { cwd: path.join(__dirname, ".."), stdio: "pipe" }
);
const T = require("./.build/s3/s3Target.js");
const C = require("./.build/s3/s3Client.js");

const defaults = { bucket: "general", keyPrefix: "img", publicUrlBase: "https://img.example.com/" };

describe("folder rules", () => {
  test("empty rules: every note goes to the default bucket", () => {
    const m = T.resolveS3Target("any/note.md", "", defaults);
    assert.deepStrictEqual(m, { kind: "s3", target: defaults });
  });

  test("empty rules and no default bucket: local", () => {
    assert.deepStrictEqual(
      T.resolveS3Target("n.md", "", { ...defaults, bucket: "" }),
      { kind: "local" }
    );
  });

  const rules = [
    "# comment",
    "",
    "PAN/Archive => local",
    "PAN => study-bucket https://study-img.example.org/",
    "/Work/Images/",
    "* => catchall https://cdn.example.com/ obs/",
  ].join("\n");

  test("parse", () => {
    const r = T.parseS3Rules(rules);
    assert.strictEqual(r.length, 4);
    assert.deepStrictEqual(r[0], { folder: "PAN/Archive", local: true });
    assert.deepStrictEqual(r[2], { folder: "Work/Images", local: false });
    assert.strictEqual(r[3].folder, "");
    assert.deepStrictEqual(r[3].target, {
      bucket: "catchall",
      publicUrlBase: "https://cdn.example.com/",
      keyPrefix: "obs/",
    });
  });

  test("first match wins, folder boundaries respected", () => {
    assert.deepStrictEqual(T.resolveS3Target("PAN/Archive/x.md", rules, defaults), { kind: "local" });
    const pan = T.resolveS3Target("PAN/Day 1/x.md", rules, defaults);
    assert.strictEqual(pan.target.bucket, "study-bucket");
    assert.strictEqual(pan.target.keyPrefix, "");
    //"PANORAMA" must not match the "PAN" rule
    assert.strictEqual(T.resolveS3Target("PANORAMA/x.md", rules, defaults).target.bucket, "catchall");
    assert.deepStrictEqual(T.resolveS3Target("Work/Images/a.md", rules, defaults), { kind: "s3", target: defaults });
  });

  test("non-empty rules without a match: local", () => {
    assert.deepStrictEqual(T.resolveS3Target("Other/x.md", "PAN", defaults), { kind: "local" });
  });

  test("allTargets lists default + rule buckets", () => {
    assert.deepStrictEqual(
      T.allTargets(rules, defaults).map((t) => t.bucket),
      ["general", "study-bucket", "catchall"]
    );
  });
});

describe("keys, content types, urls", () => {
  test("objectKeyFor", () => {
    assert.strictEqual(T.objectKeyFor("", "abc", "PNG"), "abc.png");
    assert.strictEqual(T.objectKeyFor("/img//", "abc", ".jpg"), "img/abc.jpg");
    assert.strictEqual(T.objectKeyFor("a/b", "x/y", "gif"), "a/b/x_y.gif");
  });

  test("contentTypeFor", () => {
    assert.strictEqual(T.contentTypeFor("png"), "image/png");
    assert.strictEqual(T.contentTypeFor("JPG"), "image/jpeg");
    assert.strictEqual(T.contentTypeFor("svg"), "image/svg+xml");
    assert.strictEqual(T.contentTypeFor("pdf"), "application/pdf");
    assert.strictEqual(T.contentTypeFor("unknown"), "application/octet-stream");
  });

  test("path-style and virtual-hosted locations", () => {
    const p = T.objectLocation({ endpoint: "http://10.0.0.5:3900", pathStyle: true }, "b", "img/a b.png");
    assert.deepStrictEqual(p, {
      url: "http://10.0.0.5:3900/b/img/a%20b.png",
      host: "10.0.0.5:3900",
      canonicalPath: "/b/img/a%20b.png",
    });
    const v = T.objectLocation({ endpoint: "https://s3.eu-central-1.amazonaws.com/", pathStyle: false }, "b", "k.png");
    assert.strictEqual(v.url, "https://b.s3.eu-central-1.amazonaws.com/k.png");
    assert.strictEqual(v.host, "b.s3.eu-central-1.amazonaws.com");
  });

  test("public url: base, or endpoint url when empty", () => {
    const ep = { endpoint: "https://s3.example.com", pathStyle: true };
    assert.strictEqual(
      T.publicObjectUrl(ep, { bucket: "b", keyPrefix: "", publicUrlBase: "https://img.example.com" }, "x/ä.png"),
      "https://img.example.com/x/%C3%A4.png"
    );
    assert.strictEqual(
      T.publicObjectUrl(ep, { bucket: "b", keyPrefix: "", publicUrlBase: "" }, "k.png"),
      "https://s3.example.com/b/k.png"
    );
  });

  test("own S3 urls are recognised (never downloaded again)", () => {
    const ep = { endpoint: "http://10.0.0.5:3900", pathStyle: true };
    const targets = [{ bucket: "b", keyPrefix: "", publicUrlBase: "https://img.example.com/" }];
    assert.ok(T.isOwnS3Url("https://img.example.com/abc.png", ep, targets));
    assert.ok(T.isOwnS3Url("http://10.0.0.5:3900/b/abc.png", ep, targets));
    assert.ok(!T.isOwnS3Url("https://img.example.com.evil.net/abc.png", ep, targets));
    assert.ok(!T.isOwnS3Url("https://other.example.com/abc.png", ep, targets));
  });

  test("already-stored url prefixes are recognised", () => {
    const bases = T.parseKnownUrlBases("https://img2.example.com/\n\n  not-a-url \nhttp://10.0.0.6:3902\r\n");
    assert.deepStrictEqual(bases, ["https://img2.example.com", "http://10.0.0.6:3902"]);
    assert.ok(T.matchesKnownUrlBase("https://img2.example.com/abc.png", bases));
    assert.ok(T.matchesKnownUrlBase("http://10.0.0.6:3902/x/y.gif", bases));
    assert.ok(!T.matchesKnownUrlBase("https://img2.example.com.evil.net/abc.png", bases));
    assert.ok(!T.matchesKnownUrlBase("https://other.example.com/abc.png", bases));
    assert.deepStrictEqual(T.parseKnownUrlBases(""), []);
  });

  test("plain http detection", () => {
    assert.ok(T.isPlainHttp("http://x:3900"));
    assert.ok(!T.isPlainHttp("https://x"));
    assert.ok(!T.isPlainHttp("not a url"));
  });
});

//in-memory S3: checks the signed payload hash like a real server does
function fakeS3({ failPut = false, corruptStore = false } = {}) {
  const store = new Map();
  const calls = [];
  const http = async (req) => {
    calls.push(req);
    assert.ok(req.headers.authorization.startsWith("AWS4-HMAC-SHA256 Credential=AKID/"));
    const key = new URL(req.url).pathname;
    if (req.method === "HEAD") {
      const o = store.get(key);
      if (!o) return { status: 404, headers: {} };
      return {
        status: 200,
        headers: { "Content-Length": String(o.body.byteLength), "x-amz-meta-sha256": o.meta, "content-type": o.ct },
      };
    }
    if (req.method === "PUT") {
      if (failPut) return { status: 403, headers: {}, text: "<Error><Code>AccessDenied</Code></Error>" };
      const sha = crypto.createHash("sha256").update(Buffer.from(req.body)).digest("hex");
      if (sha !== req.headers["x-amz-content-sha256"]) {
        return { status: 400, headers: {}, text: "<Error><Code>XAmzContentSHA256Mismatch</Code></Error>" };
      }
      const body = corruptStore ? req.body.slice(1) : req.body;
      store.set(key, { body, meta: req.headers["x-amz-meta-sha256"], ct: req.contentType });
      return { status: 200, headers: {} };
    }
    if (req.method === "DELETE") {
      store.delete(key);
      return { status: 204, headers: {} };
    }
    return { status: 405, headers: {} };
  };
  return { http, store, calls };
}

const cfg = {
  endpoint: "http://s3.local:3900",
  pathStyle: true,
  region: "garage",
  credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET-never-leaks" },
};
const target = { bucket: "b", keyPrefix: "img", publicUrlBase: "https://img.example.com/" };
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).buffer;
const pngSha = crypto.createHash("sha256").update(Buffer.from(png)).digest("hex");

describe("uploadDeduped", () => {
  test("uploads with sha256 key, content type, then dedupes", async () => {
    const s3 = fakeS3();
    const client = new C.S3Client(cfg, s3.http);
    const r1 = await C.uploadDeduped(client, cfg, target, { data: png, ext: "png", naming: "sha256" });
    assert.strictEqual(r1.key, `img/${pngSha}.png`);
    assert.strictEqual(r1.url, `https://img.example.com/img/${pngSha}.png`);
    assert.strictEqual(r1.uploaded, true);
    const put = s3.calls.find((c) => c.method === "PUT");
    assert.strictEqual(put.contentType, "image/png");
    assert.ok(!JSON.stringify(s3.calls).includes("SECRET-never-leaks"));

    s3.calls.length = 0;
    const r2 = await C.uploadDeduped(client, cfg, target, { data: png, ext: "png", naming: "sha256" });
    assert.strictEqual(r2.uploaded, false);
    assert.deepStrictEqual(s3.calls.map((c) => c.method), ["HEAD"]);
  });

  test("template naming: a different file with the same name gets a hash suffix", async () => {
    const s3 = fakeS3();
    const client = new C.S3Client(cfg, s3.http);
    const a = await C.uploadDeduped(client, cfg, target, { data: png, ext: "png", naming: "template", templateName: "photo" });
    assert.strictEqual(a.key, "img/photo.png");
    const other = new Uint8Array([9, 9, 9]).buffer;
    const b = await C.uploadDeduped(client, cfg, target, { data: other, ext: "png", naming: "template", templateName: "photo" });
    assert.match(b.key, /^img\/photo_[0-9a-f]{8}\.png$/);
    const again = await C.uploadDeduped(client, cfg, target, { data: png, ext: "png", naming: "template", templateName: "photo" });
    assert.strictEqual(again.key, "img/photo.png");
    assert.strictEqual(again.uploaded, false);
  });

  test("failed PUT throws with the S3 error code only", async () => {
    const client = new C.S3Client(cfg, fakeS3({ failPut: true }).http);
    await assert.rejects(
      C.uploadDeduped(client, cfg, target, { data: png, ext: "png", naming: "sha256" }),
      (e) => /HTTP 403 AccessDenied/.test(e.message) && !e.message.includes("SECRET")
    );
  });

  test("verification catches a stored object that does not match", async () => {
    const client = new C.S3Client(cfg, fakeS3({ corruptStore: true }).http);
    await assert.rejects(
      C.uploadDeduped(client, cfg, target, { data: png, ext: "png", naming: "sha256" }),
      /could not be verified/
    );
  });

  test("probeBucket: PUT, HEAD, DELETE and nothing left behind", async () => {
    const s3 = fakeS3();
    const r = await C.probeBucket(new C.S3Client(cfg, s3.http), target);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(s3.calls.map((c) => c.method), ["PUT", "HEAD", "DELETE"]);
    assert.strictEqual(s3.store.size, 0);
  });
});
