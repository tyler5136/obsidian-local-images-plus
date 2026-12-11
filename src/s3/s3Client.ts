/*
 * Minimal S3 client for the optional S3 destination: HEAD / PUT / DELETE of
 * single objects, SigV4-signed. The http transport is injected (Obsidian's
 * requestUrl in the plugin, a stub in the tests), so this file has no
 * Obsidian imports. Credentials are never logged or put into error messages.
 */
import { signV4, sha256Hex, SigV4Credentials } from "./sigv4";
import {
  S3Endpoint,
  S3Target,
  objectLocation,
  objectKeyFor,
  publicObjectUrl,
  contentTypeFor,
} from "./s3Target";

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: ArrayBuffer;
  contentType?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text?: string;
}

export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

export interface S3Config extends S3Endpoint {
  region: string;
  credentials: SigV4Credentials;
}

const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function header(res: HttpResponse, name: string): string | undefined {
  const n = name.toLowerCase();
  for (const [k, v] of Object.entries(res.headers ?? {})) {
    if (k.toLowerCase() === n) return v;
  }
  return undefined;
}

//S3 error bodies are XML: <Error><Code>AccessDenied</Code>...; only the code is reported
export function describeStatus(res: HttpResponse): string {
  const code = /<Code>([^<]{1,64})<\/Code>/.exec(res.text ?? "")?.[1];
  return code ? `HTTP ${res.status} ${code}` : `HTTP ${res.status}`;
}

export class S3Error extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = "S3Error";
  }
}

export class S3Client {
  constructor(private cfg: S3Config, private http: HttpFn) {}

  async send(
    method: string,
    bucket: string,
    key: string,
    opts: {
      body?: ArrayBuffer;
      payloadHash?: string;
      contentType?: string;
      amzHeaders?: Record<string, string>;
    } = {}
  ): Promise<HttpResponse> {
    const loc = objectLocation(this.cfg, bucket, key);
    const payloadHash =
      opts.payloadHash ??
      (opts.body ? await sha256Hex(opts.body) : EMPTY_SHA256);
    const signed = await signV4(
      {
        method,
        host: loc.host,
        canonicalPath: loc.canonicalPath,
        headers: {
          "x-amz-content-sha256": payloadHash,
          ...(opts.amzHeaders ?? {}),
        },
        payloadHash,
      },
      this.cfg.credentials,
      this.cfg.region || "us-east-1",
      "s3"
    );
    return this.http({
      url: loc.url,
      method,
      headers: signed.headers,
      body: opts.body,
      contentType: opts.contentType,
    });
  }

  head(bucket: string, key: string) {
    return this.send("HEAD", bucket, key);
  }

  put(
    bucket: string,
    key: string,
    body: ArrayBuffer,
    sha256: string,
    contentType: string
  ) {
    return this.send("PUT", bucket, key, {
      body,
      payloadHash: sha256,
      contentType,
      amzHeaders: { "x-amz-meta-sha256": sha256 },
    });
  }

  delete(bucket: string, key: string) {
    return this.send("DELETE", bucket, key);
  }
}

export type S3KeyNaming = "sha256" | "template";

export interface UploadOpts {
  data: ArrayBuffer;
  ext: string;
  naming: S3KeyNaming;
  //rendered FileNameTemplate (without extension), used when naming == "template"
  templateName?: string;
}

export interface UploadResult {
  key: string;
  url: string;
  uploaded: boolean; //false = identical object already existed (dedupe)
  sha256: string;
}

//an existing object is reused only if it is provably the same content
function sameObject(res: HttpResponse, size: number, sha: string, naming: S3KeyNaming): boolean {
  if (res.status !== 200) return false;
  const len = header(res, "content-length");
  if (len !== undefined && Number(len) !== size) return false;
  const meta = header(res, "x-amz-meta-sha256");
  if (meta) return meta === sha;
  //no checksum metadata (uploaded by something else): a content-addressed key
  //with the right size is trusted, a template name is not
  return naming === "sha256" && len !== undefined;
}

/*
 * Upload with dedupe and verification:
 *  1. key = sha256(content).ext (or the plugin's file name template)
 *  2. HEAD: identical object already there -> just link it
 *     (template names that collide with different content get a _<sha8> suffix)
 *  3. PUT, signed with the payload sha256 (the server rejects a corrupted body)
 *  4. HEAD again: status 200, size and sha256 metadata must match before the
 *     caller rewrites the note
 */
export async function uploadDeduped(
  client: S3Client,
  cfg: S3Endpoint,
  target: S3Target,
  opts: UploadOpts
): Promise<UploadResult> {
  const size = opts.data.byteLength;
  const sha = await sha256Hex(opts.data);
  const baseName =
    opts.naming === "template" && opts.templateName ? opts.templateName : sha;
  let key = objectKeyFor(target.keyPrefix, baseName, opts.ext);

  let existing = await client.head(target.bucket, key);
  if (
    opts.naming === "template" &&
    existing.status === 200 &&
    !sameObject(existing, size, sha, opts.naming)
  ) {
    key = objectKeyFor(target.keyPrefix, `${baseName}_${sha.slice(0, 8)}`, opts.ext);
    existing = await client.head(target.bucket, key);
  }

  const url = publicObjectUrl(cfg, target, key);

  if (sameObject(existing, size, sha, opts.naming)) {
    return { key, url, uploaded: false, sha256: sha };
  }

  const put = await client.put(
    target.bucket,
    key,
    opts.data,
    sha,
    contentTypeFor(opts.ext)
  );
  if (put.status < 200 || put.status >= 300) {
    throw new S3Error("upload failed: " + describeStatus(put), put.status);
  }

  const check = await client.head(target.bucket, key);
  if (!sameObject(check, size, sha, "template")) {
    throw new S3Error(
      "upload could not be verified: " +
        describeStatus(check) +
        " size " +
        String(header(check, "content-length")) +
        "/" +
        size,
      check.status
    );
  }
  return { key, url, uploaded: true, sha256: sha };
}

export interface ProbeResult {
  ok: boolean;
  steps: string[];
}

//"Test connection": PUT, HEAD and DELETE a tiny probe object
export async function probeBucket(
  client: S3Client,
  target: S3Target
): Promise<ProbeResult> {
  const steps: string[] = [];
  const key = objectKeyFor(
    target.keyPrefix,
    ".local-images-plus-probe-" + Math.random().toString(16).slice(2, 10),
    "txt"
  );
  const body = new TextEncoder().encode("local-images-plus connection test\n")
    .buffer as ArrayBuffer;
  try {
    const sha = await sha256Hex(body);
    const put = await client.put(target.bucket, key, body, sha, "text/plain");
    steps.push("PUT " + describeStatus(put));
    if (put.status < 200 || put.status >= 300) return { ok: false, steps };

    const head = await client.head(target.bucket, key);
    steps.push("HEAD " + describeStatus(head));
    const ok = sameObject(head, body.byteLength, sha, "template");

    const del = await client.delete(target.bucket, key);
    steps.push("DELETE " + describeStatus(del));
    if (del.status < 200 || del.status >= 300) {
      steps.push("probe object left behind: " + key);
    }
    return { ok, steps };
  } catch (e) {
    steps.push("network error: " + String((e as Error)?.message ?? e));
    return { ok: false, steps };
  }
}
