/*
 * Optional live test of the S3 client against a real S3-compatible server
 * (MinIO, Garage, AWS, ...). Skipped unless these are set:
 *   S3_TEST_ENDPOINT  e.g. http://127.0.0.1:9000
 *   S3_TEST_REGION    e.g. us-east-1
 *   S3_TEST_BUCKET    a throwaway bucket
 *   S3_TEST_KEY_ID / S3_TEST_SECRET
 *   S3_TEST_PATH_STYLE  "false" for virtual-hosted style (default: path style)
 * Every object the test creates is deleted again.
 */
const { execSync } = require("child_process");
const path = require("path");
const crypto = require("crypto");
const { test, describe, after } = require("node:test");
const assert = require("node:assert");

const env = process.env;
const enabled = Boolean(
  env.S3_TEST_ENDPOINT && env.S3_TEST_BUCKET && env.S3_TEST_KEY_ID && env.S3_TEST_SECRET
);

describe("live S3", { skip: !enabled && "S3_TEST_* not set" }, () => {
  execSync(
    "npx tsc src/s3/s3Client.ts --outDir tests/.build/s3 --module commonjs --target es2020 --lib es2020,dom --skipLibCheck",
    { cwd: path.join(__dirname, ".."), stdio: "pipe" }
  );
  const C = require("./.build/s3/s3Client.js");

  //node's fetch as transport (Obsidian uses requestUrl)
  const http = async (req) => {
    const res = await fetch(req.url, {
      method: req.method,
      headers: { ...req.headers, ...(req.contentType ? { "content-type": req.contentType } : {}) },
      body: req.body ? Buffer.from(req.body) : undefined,
    });
    const headers = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    const buf = req.method === "HEAD" ? new ArrayBuffer(0) : await res.arrayBuffer();
    return { status: res.status, headers, text: Buffer.from(buf).toString("utf8"), body: buf };
  };

  const cfg = {
    endpoint: env.S3_TEST_ENDPOINT,
    pathStyle: env.S3_TEST_PATH_STYLE !== "false",
    region: env.S3_TEST_REGION || "us-east-1",
    credentials: { accessKeyId: env.S3_TEST_KEY_ID, secretAccessKey: env.S3_TEST_SECRET },
  };
  const client = new C.S3Client(cfg, http);
  const run = crypto.randomBytes(4).toString("hex");
  const target = { bucket: env.S3_TEST_BUCKET, keyPrefix: `lip-live-${run}`, publicUrlBase: "" };
  const created = [];

  after(async () => {
    for (const k of created) await client.delete(target.bucket, k);
  });

  const data = crypto.randomBytes(2048).buffer;

  test("test connection probe", async () => {
    const r = await C.probeBucket(client, target);
    assert.ok(r.ok, r.steps.join(", "));
  });

  test("upload, verify, read back, dedupe", async () => {
    const r1 = await C.uploadDeduped(client, cfg, target, { data, ext: "png", naming: "sha256" });
    created.push(r1.key);
    assert.strictEqual(r1.uploaded, true);
    const get = await client.send("GET", target.bucket, r1.key);
    assert.strictEqual(get.status, 200);
    assert.strictEqual(
      crypto.createHash("sha256").update(Buffer.from(get.body)).digest("hex"),
      r1.sha256
    );
    assert.strictEqual(C.header(get, "content-type"), "image/png");
    const r2 = await C.uploadDeduped(client, cfg, target, { data, ext: "png", naming: "sha256" });
    assert.strictEqual(r2.uploaded, false);
    assert.strictEqual(r2.key, r1.key);
  });

  test("template names with spaces / unicode are signed correctly", async () => {
    const r = await C.uploadDeduped(client, cfg, target, {
      data, ext: "jpg", naming: "template", templateName: "my photo (ä) +1",
    });
    created.push(r.key);
    assert.strictEqual(r.uploaded, true);
    const other = crypto.randomBytes(100).buffer;
    const r2 = await C.uploadDeduped(client, cfg, target, {
      data: other, ext: "jpg", naming: "template", templateName: "my photo (ä) +1",
    });
    created.push(r2.key);
    assert.notStrictEqual(r2.key, r.key);
  });

  test("wrong secret: rejected, error does not leak credentials", async () => {
    const bad = new C.S3Client({ ...cfg, credentials: { accessKeyId: cfg.credentials.accessKeyId, secretAccessKey: "wrong-secret-value" } }, http);
    await assert.rejects(
      C.uploadDeduped(bad, cfg, target, { data, ext: "bin", naming: "sha256" }).then((r) => created.push(r.key)),
      (e) => /HTTP 403/.test(e.message) && !e.message.includes("wrong-secret-value") && !e.message.includes(env.S3_TEST_SECRET)
    );
  });
});
