/*
 * Pure helpers for the optional S3 destination: folder rules, object keys,
 * content types and URLs. No Obsidian imports (unit-tested in node).
 */
import { encodeS3Path } from "./sigv4";

export interface S3Target {
  bucket: string;
  keyPrefix: string;
  publicUrlBase: string;
}

export type S3TargetDefaults = S3Target;

//result of matching a note against the folder rules
export type S3RuleMatch = { kind: "s3"; target: S3Target } | { kind: "local" };

export interface S3Rule {
  folder: string; //"" = every note
  local: boolean;
  target?: Partial<S3Target>;
}

function normFolder(f: string): string {
  const t = f.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return t === "*" ? "" : t;
}

/*
 * One rule per line, first match wins. Blank lines and lines starting with # are ignored.
 *   Folder/Sub                          -> default bucket / prefix / public URL
 *   Folder/Sub => local                 -> keep saving into the vault
 *   Folder/Sub => bucket [publicUrlBase] [keyPrefix]
 *   * => ...                            -> any note (catch-all)
 * An empty rule list sends every note to the default target.
 * With a non-empty list, notes that match no rule are saved locally.
 */
export function parseS3Rules(text: string): S3Rule[] {
  const rules: S3Rule[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=>");
    const folder = normFolder(idx >= 0 ? line.slice(0, idx) : line);
    const rhs = idx >= 0 ? line.slice(idx + 2).trim() : "";
    if (!rhs) {
      rules.push({ folder, local: false });
      continue;
    }
    const parts = rhs.split(/\s+/);
    if (parts[0].toLowerCase() === "local") {
      rules.push({ folder, local: true });
      continue;
    }
    rules.push({
      folder,
      local: false,
      target: {
        bucket: parts[0],
        publicUrlBase: parts[1] ?? "",
        keyPrefix: parts[2] ?? "",
      },
    });
  }
  return rules;
}

export function folderMatches(notePath: string, folder: string): boolean {
  if (folder === "") return true;
  const p = notePath.replace(/\\/g, "/").replace(/^\/+/, "");
  return p === folder || p.startsWith(folder + "/");
}

export function resolveS3Target(
  notePath: string,
  rulesText: string,
  defaults: S3TargetDefaults
): S3RuleMatch {
  const rules = parseS3Rules(rulesText);
  if (rules.length === 0) {
    return defaults.bucket
      ? { kind: "s3", target: { ...defaults } }
      : { kind: "local" };
  }
  for (const r of rules) {
    if (!folderMatches(notePath, r.folder)) continue;
    if (r.local) return { kind: "local" };
    const t: S3Target = r.target
      ? {
          bucket: r.target.bucket,
          publicUrlBase: r.target.publicUrlBase || "",
          keyPrefix: r.target.keyPrefix || "",
        }
      : { ...defaults };
    return t.bucket ? { kind: "s3", target: t } : { kind: "local" };
  }
  return { kind: "local" };
}

//"img/" + "abc.png"; tolerates missing/extra slashes in the prefix
export function joinKey(prefix: string, name: string): string {
  const p = (prefix ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  return p ? p + "/" + name : name;
}

export function objectKeyFor(
  prefix: string,
  baseName: string,
  ext: string
): string {
  const e = (ext ?? "").replace(/^\./, "").toLowerCase();
  const safeBase = baseName.replace(/[\\/]/g, "_");
  return joinKey(prefix, e ? `${safeBase}.${e}` : safeBase);
}

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  pdf: "application/pdf",
  epub: "application/epub+zip",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
};

//ext comes from getFileExt(): magic bytes first, then the url extension
export function contentTypeFor(ext: string): string {
  return MIME[(ext ?? "").replace(/^\./, "").toLowerCase()] ?? "application/octet-stream";
}

export interface S3Endpoint {
  endpoint: string; //e.g. https://s3.eu-central-1.amazonaws.com or http://10.0.0.5:3900
  pathStyle: boolean;
}

export interface S3ObjectLocation {
  url: string; //full request url (encoded)
  host: string; //host[:port] as sent
  canonicalPath: string; //encoded path used for signing
}

//where to send API requests for bucket/key
export function objectLocation(
  ep: S3Endpoint,
  bucket: string,
  key: string
): S3ObjectLocation {
  const u = new URL(ep.endpoint);
  const basePath = u.pathname.replace(/\/+$/, "");
  const host = ep.pathStyle ? u.host : `${bucket}.${u.host}`;
  const rawPath = ep.pathStyle
    ? `${basePath}/${bucket}/${key}`
    : `${basePath}/${key}`;
  const canonicalPath = encodeS3Path(rawPath);
  return {
    url: `${u.protocol}//${host}${canonicalPath}`,
    host,
    canonicalPath,
  };
}

//the url written into the note
export function publicObjectUrl(
  ep: S3Endpoint,
  target: S3Target,
  key: string
): string {
  const base = (target.publicUrlBase ?? "").trim();
  if (!base) {
    return objectLocation(ep, target.bucket, key).url;
  }
  return base.replace(/\/+$/, "") + "/" + encodeS3Path(key);
}

//extra url prefixes (one per line) whose links are already stored remotely
export function parseKnownUrlBases(text: string): string[] {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\/+$/, ""))
    .filter((l) => /^https?:\/\/[^/]+/i.test(l));
}

export function matchesKnownUrlBase(link: string, bases: string[]): boolean {
  const l = String(link ?? "");
  return bases.some((b) => l.startsWith(b + "/"));
}

//links that already point at the bucket must never be downloaded again
export function isOwnS3Url(
  link: string,
  ep: S3Endpoint,
  targets: S3Target[]
): boolean {
  const l = String(link ?? "");
  for (const t of targets) {
    const base = (t.publicUrlBase ?? "").trim().replace(/\/+$/, "");
    if (base && l.startsWith(base + "/")) return true;
    if (t.bucket && ep.endpoint) {
      try {
        const root = objectLocation(ep, t.bucket, "").url;
        if (l.startsWith(root)) return true;
      } catch (e) {
        //bad endpoint: nothing to compare against
      }
    }
  }
  return false;
}

export function allTargets(rulesText: string, defaults: S3TargetDefaults): S3Target[] {
  const out: S3Target[] = [];
  if (defaults.bucket) out.push(defaults);
  for (const r of parseS3Rules(rulesText)) {
    if (r.target?.bucket) {
      out.push({
        bucket: r.target.bucket,
        publicUrlBase: r.target.publicUrlBase || "",
        keyPrefix: r.target.keyPrefix || "",
      });
    }
  }
  return out;
}

export function isPlainHttp(endpoint: string): boolean {
  try {
    return new URL(endpoint).protocol === "http:";
  } catch (e) {
    return false;
  }
}
