/*
 * SigV4 signer (src/s3/sigv4.ts) against AWS's published test vectors:
 *  - the generic aws-sig-v4-test-suite (tests/fixtures-sigv4-suite.json)
 *  - the S3 examples from the S3 API reference
 *    ("Signature calculations for the Authorization header: single chunk")
 */
const { execSync } = require("child_process");
const path = require("path");
const { test, describe } = require("node:test");
const assert = require("node:assert");

execSync(
  "npx tsc src/s3/sigv4.ts --outDir tests/.build/s3 --module commonjs --target es2020 --lib es2020,dom --skipLibCheck",
  { cwd: path.join(__dirname, ".."), stdio: "pipe" }
);
const { signV4, sha256Hex, encodeS3Path } = require("./.build/s3/sigv4.js");

const suite = require("./fixtures-sigv4-suite.json");

describe("aws-sig-v4-test-suite", () => {
  for (const c of suite.cases) {
    test(c.name, async () => {
      const headers = { ...c.headers };
      //post-sts-header-after: the token is added AFTER signing, so it must not be signed
      let sessionToken;
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === "x-amz-security-token") {
          sessionToken = headers[k];
        }
      }
      const res = await signV4(
        {
          method: c.method,
          host: headers.host,
          canonicalPath: encodeS3Path(c.path),
          query: Object.entries(c.query),
          headers,
          payloadHash: await sha256Hex(c.body),
        },
        { ...suite.credentials, sessionToken },
        suite.region,
        suite.service,
        new Date(suite.signingDate)
      );
      assert.strictEqual(res.authorization, c.authorization);
    });
  }
});

describe("S3 API reference examples", () => {
  const creds = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  };
  const date = new Date("2013-05-24T00:00:00Z");
  const host = "examplebucket.s3.amazonaws.com";
  const emptyHash =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

  test("GET object with Range", async () => {
    const res = await signV4(
      {
        method: "GET",
        host,
        canonicalPath: encodeS3Path("/test.txt"),
        headers: { range: "bytes=0-9", "x-amz-content-sha256": emptyHash },
        payloadHash: emptyHash,
      },
      creds,
      "us-east-1",
      "s3",
      date
    );
    assert.match(
      res.authorization,
      /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/
    );
  });

  test("PUT object (key with $, signed Date + storage class)", async () => {
    const body = "Welcome to Amazon S3.";
    const hash = await sha256Hex(body);
    assert.strictEqual(
      hash,
      "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072"
    );
    const res = await signV4(
      {
        method: "PUT",
        host,
        canonicalPath: encodeS3Path("/test$file.text"),
        headers: {
          date: "Fri, 24 May 2013 00:00:00 GMT",
          "x-amz-storage-class": "REDUCED_REDUNDANCY",
          "x-amz-content-sha256": hash,
        },
        payloadHash: hash,
      },
      creds,
      "us-east-1",
      "s3",
      date
    );
    assert.match(
      res.authorization,
      /SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/
    );
  });

  test("GET bucket lifecycle (empty query value)", async () => {
    const res = await signV4(
      {
        method: "GET",
        host,
        canonicalPath: "/",
        query: [["lifecycle", ""]],
        headers: { "x-amz-content-sha256": emptyHash },
        payloadHash: emptyHash,
      },
      creds,
      "us-east-1",
      "s3",
      date
    );
    assert.match(
      res.authorization,
      /Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543$/
    );
  });

  test("GET bucket list objects (query ordering)", async () => {
    const res = await signV4(
      {
        method: "GET",
        host,
        canonicalPath: "/",
        query: [
          ["prefix", "J"],
          ["max-keys", "2"],
        ],
        headers: { "x-amz-content-sha256": emptyHash },
        payloadHash: emptyHash,
      },
      creds,
      "us-east-1",
      "s3",
      date
    );
    assert.match(
      res.authorization,
      /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/
    );
  });

  test("returned headers never include host and always include authorization", async () => {
    const res = await signV4(
      { method: "HEAD", host, canonicalPath: "/k", payloadHash: emptyHash },
      creds,
      "us-east-1",
      "s3",
      date
    );
    assert.strictEqual(res.headers.host, undefined);
    assert.ok(res.headers.authorization.startsWith("AWS4-HMAC-SHA256 "));
    assert.strictEqual(res.headers["x-amz-date"], "20130524T000000Z");
    //the secret never appears in anything the signer returns
    assert.ok(!JSON.stringify(res).includes(creds.secretAccessKey));
  });
});
