/*
 * AWS Signature Version 4 request signing, implemented on WebCrypto
 * (SubtleCrypto HMAC / SHA-256). No AWS SDK, no Obsidian imports:
 * works in Obsidian (desktop + mobile) and in Node >= 19 for the tests.
 *
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/create-signed-request.html
 */

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SigV4Request {
  method: string;
  //host[:port] exactly as it will be sent in the Host header
  host: string;
  //already-encoded canonical path, e.g. "/bucket/a%20b.png" (see encodeS3Path)
  canonicalPath: string;
  query?: Array<[string, string]>;
  //extra headers to sign (host and x-amz-date are added automatically)
  headers?: Record<string, string>;
  //hex sha256 of the payload, or "UNSIGNED-PAYLOAD"
  payloadHash: string;
}

export interface SigV4Result {
  //headers to send with the request (host is NOT included: the http client sets it)
  headers: Record<string, string>;
  authorization: string;
  canonicalRequest: string;
  stringToSign: string;
}

const ALGORITHM = "AWS4-HMAC-SHA256";

const enc = new TextEncoder();

function subtle(): SubtleCrypto {
  const c: Crypto | undefined = (globalThis as any).crypto;
  if (!c || !c.subtle) {
    throw new Error("WebCrypto (crypto.subtle) is not available");
  }
  return c.subtle;
}

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function toBytes(data: string | ArrayBuffer | Uint8Array): Uint8Array {
  if (typeof data === "string") return enc.encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

export async function sha256Hex(
  data: string | ArrayBuffer | Uint8Array
): Promise<string> {
  return toHex(await subtle().digest("SHA-256", toBytes(data)));
}

async function hmac(
  key: ArrayBuffer | Uint8Array,
  data: string
): Promise<ArrayBuffer> {
  const k = await subtle().importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return subtle().sign("HMAC", k, enc.encode(data));
}

//RFC 3986 encoding as required by SigV4 (everything but A-Z a-z 0-9 - _ . ~)
export function uriEncode(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

//encode every path segment once, keep the slashes (S3 style: no double encoding)
export function encodeS3Path(rawPath: string): string {
  return rawPath.split("/").map(uriEncode).join("/");
}

export function amzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function canonicalQuery(query: Array<[string, string]> = []): string {
  return query
    .map(([k, v]) => [uriEncode(k), uriEncode(v)])
    .sort((a, b) =>
      a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0
    )
    .map(([k, v]) => k + "=" + v)
    .join("&");
}

export async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string
): Promise<ArrayBuffer> {
  const kDate = await hmac(enc.encode("AWS4" + secretAccessKey), dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

export async function signV4(
  req: SigV4Request,
  creds: SigV4Credentials,
  region: string,
  service: string,
  date: Date = new Date()
): Promise<SigV4Result> {
  const { amzDate: xAmzDate, dateStamp } = amzDate(date);

  //collect headers (lowercase names); host + x-amz-date are always signed
  const signed: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    signed[k.toLowerCase()] = v;
  }
  signed["host"] = signed["host"] ?? req.host;
  signed["x-amz-date"] = signed["x-amz-date"] ?? xAmzDate;
  if (creds.sessionToken) {
    signed["x-amz-security-token"] = creds.sessionToken;
  }

  const names = Object.keys(signed).sort();
  const canonicalHeaders = names
    .map((n) => n + ":" + String(signed[n]).trim().replace(/\s+/g, " ") + "\n")
    .join("");
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    req.method.toUpperCase(),
    req.canonicalPath || "/",
    canonicalQuery(req.query),
    canonicalHeaders,
    signedHeaders,
    req.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    signed["x-amz-date"],
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const key = await deriveSigningKey(
    creds.secretAccessKey,
    dateStamp,
    region,
    service
  );
  const signature = toHex(await hmac(key, stringToSign));

  const authorization =
    `${ALGORITHM} Credential=${creds.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const headers: Record<string, string> = {};
  for (const n of names) {
    if (n !== "host") headers[n] = signed[n];
  }
  headers["authorization"] = authorization;

  return { headers, authorization, canonicalRequest, stringToSign };
}
