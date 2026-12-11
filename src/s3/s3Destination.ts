/*
 * Glue between the plugin settings / Obsidian and the S3 client.
 */
import { App, requestUrl } from "obsidian";
import { ISettings } from "../config";
import {
  S3Client,
  HttpFn,
  uploadDeduped,
  probeBucket,
  UploadResult,
  ProbeResult,
} from "./s3Client";
import {
  S3Endpoint,
  S3Target,
  resolveS3Target,
  allTargets,
  isOwnS3Url,
  parseKnownUrlBases,
  matchesKnownUrlBase,
} from "./s3Target";
import {
  getSecret,
  S3_SECRET_KEY_ID,
  S3_SESSION_TOKEN_ID,
} from "./s3Secrets";

//Obsidian's requestUrl: no CORS, works for any endpoint. throw:false so S3 errors are inspectable
export const obsidianHttp: HttpFn = async (req) => {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    contentType: req.contentType,
    throw: false,
  });
  let text = "";
  if (res.status >= 400) {
    try {
      text = res.text;
    } catch (e) {
      text = "";
    }
  }
  return { status: res.status, headers: res.headers ?? {}, text };
};

export function s3Endpoint(settings: ISettings): S3Endpoint {
  return { endpoint: settings.s3Endpoint.trim(), pathStyle: settings.s3PathStyle };
}

export function defaultTarget(settings: ISettings): S3Target {
  return {
    bucket: settings.s3Bucket.trim(),
    keyPrefix: settings.s3KeyPrefix.trim(),
    publicUrlBase: settings.s3PublicUrlBase.trim(),
  };
}

//null when S3 is off or this note is not covered by the folder rules
export function s3TargetForNote(settings: ISettings, notePath: string): S3Target | null {
  if (!settings.s3Enabled || !settings.s3Endpoint.trim()) return null;
  const m = resolveS3Target(notePath, settings.s3FolderRules, defaultTarget(settings));
  return m.kind === "s3" ? m.target : null;
}

export function isS3Link(settings: ISettings, link: string): boolean {
  if (!settings.s3Enabled) return false;
  if (matchesKnownUrlBase(link, parseKnownUrlBases(settings.s3KnownUrlBases))) return true;
  if (!settings.s3Endpoint.trim()) return false;
  return isOwnS3Url(
    link,
    s3Endpoint(settings),
    allTargets(settings.s3FolderRules, defaultTarget(settings))
  );
}

export const S3_CREDENTIALS_MISSING_MSG =
  "S3 access key id or secret access key is not set on this device";

//true when the access key id or the device-local secret is missing
export function s3CredentialsMissing(app: App, settings: ISettings): boolean {
  return !settings.s3AccessKeyId.trim() || !getSecret(app, S3_SECRET_KEY_ID);
}

/*
 * The plugin folder (data.json included) is often synced to several devices, but the
 * secret is kept per device. On a device without it, a note that would go to S3 must
 * follow the failure mode: "keep" = do nothing at all (no download, no vault writes,
 * no link changes), "local" = the classic behaviour (save into the vault).
 */
export function s3SkipNoteForMissingCredentials(
  app: App,
  settings: ISettings,
  notePath: string
): boolean {
  return (
    settings.s3OnFailure === "keep" &&
    s3TargetForNote(settings, notePath) !== null &&
    s3CredentialsMissing(app, settings)
  );
}

//one notice per session about the missing secret, not one per image or note
let missingCredentialsNoticeShown = false;
export function claimMissingCredentialsNotice(): boolean {
  if (missingCredentialsNoticeShown) return false;
  missingCredentialsNoticeShown = true;
  return true;
}
export function resetMissingCredentialsNotice(): void {
  missingCredentialsNoticeShown = false;
}

export function makeS3Client(app: App, settings: ISettings, http: HttpFn = obsidianHttp): S3Client {
  if (s3CredentialsMissing(app, settings)) {
    throw new Error(S3_CREDENTIALS_MISSING_MSG);
  }
  const secretAccessKey = getSecret(app, S3_SECRET_KEY_ID);
  const sessionToken = getSecret(app, S3_SESSION_TOKEN_ID);
  return new S3Client(
    {
      ...s3Endpoint(settings),
      region: settings.s3Region.trim() || "us-east-1",
      credentials: {
        accessKeyId: settings.s3AccessKeyId.trim(),
        secretAccessKey,
        sessionToken: sessionToken || undefined,
      },
    },
    http
  );
}

export async function uploadToS3(
  app: App,
  settings: ISettings,
  target: S3Target,
  data: ArrayBuffer,
  ext: string,
  templateName: string
): Promise<UploadResult> {
  const client = makeS3Client(app, settings);
  return uploadDeduped(client, s3Endpoint(settings), target, {
    data,
    ext,
    naming: settings.s3KeyNaming,
    templateName,
  });
}

export async function testS3Connection(app: App, settings: ISettings): Promise<ProbeResult> {
  let client: S3Client;
  try {
    client = makeS3Client(app, settings);
  } catch (e) {
    return { ok: false, steps: [String((e as Error).message)] };
  }
  const targets = allTargets(settings.s3FolderRules, defaultTarget(settings));
  if (targets.length === 0) {
    return { ok: false, steps: ["no bucket configured"] };
  }
  const steps: string[] = [];
  let ok = true;
  const seen = new Set<string>();
  for (const t of targets) {
    const id = t.bucket + "/" + t.keyPrefix;
    if (seen.has(id)) continue;
    seen.add(id);
    const r = await probeBucket(client, t);
    ok = ok && r.ok;
    steps.push(`${t.bucket}: ${r.ok ? "OK" : "FAILED"} (${r.steps.join(", ")})`);
  }
  return { ok, steps };
}
