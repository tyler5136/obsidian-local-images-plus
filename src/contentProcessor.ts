import { nodePath } from "./nodeShim";
const path = nodePath;
import { App, DataAdapter, TFile, Plugin } from "obsidian";

import {
  isUrl,
  safeGetConfig,
  downloadImage,
  readFromDisk,
  logError,
  trimAny,
  CtagsBrcks,
  CtagsWhS,
  pathJoin,
  normalizePath,
  base64ToBuff,
  md5Sig,
  extractSamples,
  getFileExt,
  blobToJpegArrayBuffer,
  renderNameTemplate,
  resolveUniqueName,
  buildImageTag,
  FileNameCtx,
  ParsedLink,
  showBalloon,
} from "./utils";

import {
  s3TargetForNote,
  isS3Link,
  uploadToS3,
  s3CredentialsMissing,
  claimMissingCredentialsNotice,
  S3_CREDENTIALS_MISSING_MSG,
} from "./s3/s3Destination";
import { translate } from "./i18n";

import {
  ISettings,
  URL_PATTERN,
} from "./config";

import AsyncLock from "async-lock";
import { moment } from "obsidian";

export function imageTagProcessor(
  app: Plugin,
  noteFile: TFile,
  settings: ISettings,
  defaultdir: boolean,
  source: string = ""
): (replPattern: ParsedLink) => Promise<[string, string, string] | null> {
  //////////??????????????????????????????
  const unique = Math.random().toString(16).slice(2);
  const lock = new AsyncLock();

  async function processImageTag(replPattern: ParsedLink): Promise<[string, string, string] | null> {
    let { replp, anchor, link, outerLink, protocol, caption, AttSize, keypart, q1, q2 } =
      replPattern;

    logError("processImageTag: " + replp);
    logError(replPattern);
    if (!isUrl(link)) {
      return replp;
    }

    //already uploaded to the configured S3 bucket: never download it again
    if (isS3Link(settings, link)) {
      return replp;
    }

    //S3 target but no secret on this device: with "keep" nothing is downloaded or changed
    const s3NoCreds =
      s3TargetForNote(settings, noteFile.path) !== null &&
      s3CredentialsMissing(app.app, settings);
    if (s3NoCreds && settings.s3OnFailure === "keep") {
      if (claimMissingCredentialsNotice()) {
        showBalloon(
          translate("S3 upload failed: {p}", [S3_CREDENTIALS_MISSING_MSG]) +
            "\n" +
            translate("The link was left unchanged."),
          settings.showNotifications
        );
      }
      return replp;
    }

    // check url excludes
    if (settings.UrlExcludeRegexps) {
      const lines = settings.UrlExcludeRegexps.split(/[\n\r]+/)
        .map((l) => l.trim())
        .filter((l) => l);
      for (const r of lines) {
        try {
          if (new RegExp(r, "i").test(link)) {
            logError("URL excluded by regexp: " + r + " -> " + link);
            return replp;
          }
        } catch (e) {
          logError("Bad exclude regexp: " + r + " " + String(e));
        }
      }
    }

    try {
      let fpath = link.replace(protocol, "");
      let fileData: ArrayBuffer;

      if (protocol == "data:") {
        logError("ReadBase64: \r\n" + link, false);
        fileData = base64ToBuff(link);
      } else if (protocol == "file:") {
        logError("Readlocal: \r\n" + fpath, false);
        fileData = await readFromDisk(fpath);
        if (fileData === null) {
          fileData = await readFromDisk(decodeURI(fpath));
        }
      } else {
        //Try to download several times, rotating the referer: origin first, then frontmatter 'source'
        const origin = link.match(URL_PATTERN)
          ? link.match(URL_PATTERN)[0]
          : "";
        const referers: Array<string> = [];
        for (const candidate of [origin, source]) {
          const value = String(candidate ?? "").trim();
          if (value.length != 0 && !referers.includes(value)) {
            referers.push(value);
          }
        }
        let trycount = 0;
        while (trycount < settings.tryCount) {
          const referer =
            referers.length != 0 ? referers[trycount % referers.length] : "";
          fileData = await downloadImage(link, referer);
          logError(
            "\r\n\nDownloading (try): " +
              trycount +
              " referer: " +
              referer +
              "\r\n\n"
          );
          if (fileData !== null) {
            break;
          }
          trycount++;
        }
      }
      if (fileData === null) {
        logError(
          "Cannot copy/download an attachment! Try to add referer in frontmatter 'source' field.",
          false
        );
        return null;
      }

      if (Math.round(fileData.byteLength / 1024) < settings.filesizeLimit) {
        logError("Lower limit of the file size!", false);
        return null;
      }

      try {
        const mediaDir = await getMDir(
          app.app,
          noteFile,
          settings,
          defaultdir,
          unique
        );

        const { fileName, s3Url } = await lock.acquire(
          link,
          async function () {
            const parsedUrl = new URL(link);

            let fileExt = await getFileExt(fileData, parsedUrl.pathname);

            if (fileExt == "png" && settings.PngToJpeg) {
              fileData = await blobToJpegArrayBuffer(
                fileData,
                settings.JpegQuality * 0.01,
                settings.ImgCompressionType
              );
              logError("arbuf: ");
              logError(fileData);

              // If conversion failed, keep original data and log warning
              if (fileData == null) {
                logError("Image compression failed, using original file data", false);
                // fileData remains the original ArrayBuffer, conversion was skipped
              }
            }
            //optional S3 destination: upload instead of writing into the vault
            const s3Target = s3TargetForNote(settings, noteFile.path);
            if (s3Target) {
              //the png -> jpeg conversion above may have changed the type
              fileExt = await getFileExt(fileData, parsedUrl.pathname);
              if (!acceptedExt(fileExt, settings)) {
                return { fileName: "", needWrite: false, s3Url: "" };
              }
              if (s3NoCreds) {
                //failure mode "local": save into the vault, tell the user once per session
                if (claimMissingCredentialsNotice()) {
                  showBalloon(
                    translate("S3 upload failed: {p}", [S3_CREDENTIALS_MISSING_MSG]) +
                      "\n" +
                      translate("The file was saved into the vault instead."),
                    settings.showNotifications
                  );
                }
              } else {
                try {
                  const res = await uploadToS3(
                    app.app,
                    settings,
                    s3Target,
                    fileData,
                    fileExt,
                    templateBaseName(link, fileData, settings, {
                      notename: noteFile.basename,
                      date: moment().format(settings.DateFormat),
                    })
                  );
                  logError(
                    "S3 " + (res.uploaded ? "uploaded: " : "already exists: ") + res.key,
                    false
                  );
                  return { fileName: "", needWrite: false, s3Url: res.url };
                } catch (e) {
                  const msg = String((e as Error)?.message ?? e);
                  logError("S3 upload failed: " + msg, false);
                  showBalloon(
                    translate("S3 upload failed: {p}", [msg]) +
                      "\n" +
                      (settings.s3OnFailure === "keep"
                        ? translate("The link was left unchanged.")
                        : translate("The file was saved into the vault instead.")),
                    settings.showNotifications
                  );
                  if (settings.s3OnFailure === "keep") {
                    return { fileName: "", needWrite: false, s3Url: "" };
                  }
                }
              }
            }

            const { fileName, needWrite } = await chooseFileName(
              app.app.vault.adapter,
              mediaDir,
              link,
              fileData,
              settings,
              {
                notename: noteFile.basename,
                date: moment().format(settings.DateFormat),
              }
            );

            if (needWrite && fileName) {
              await app.ensureFolderExists(mediaDir);
              try {
                await app.app.vault.createBinary(fileName, fileData);
              } catch (e) {
                logError(e);
                throw e;
              }
            }

            return { fileName, needWrite, s3Url: "" };
          }
        );

        if (s3Url) {
          //a remote url only renders as a markdown embed, never as a wikilink
          const { imageTag, bareImageTag } = buildImageTag({
            pathWiki: s3Url,
            pathMd: s3Url,
            pathMdAngle: s3Url,
            anchor,
            caption,
            attSize: AttSize,
            keypart,
            q1,
            q2,
            useMd: true,
            useCaptions: settings.useCaptions,
            plainFmPaths: settings.plainFmPaths,
            useMarkdownLinkFormat: false,
            sourceUrl: outerLink ?? link,
            saveSourceUrl: settings.saveSourceUrl,
          });
          return [replp, imageTag, bareImageTag];
        }

        if (fileName) {
          let { pathWiki, pathMd, pathMdAngle } = await getRDir(
            noteFile,
            settings,
            fileName,
            link
          );

          const useMd =
            settings.useMarkdownLinkFormat ||
            safeGetConfig(app.app.vault, "useMarkdownLinks", false);

          const { imageTag, bareImageTag } = buildImageTag({
            pathWiki,
            pathMd,
            pathMdAngle,
            anchor,
            caption,
            attSize: AttSize,
            keypart,
            q1,
            q2,
            useMd,
            useCaptions: settings.useCaptions,
            plainFmPaths: settings.plainFmPaths,
            useMarkdownLinkFormat: settings.useMarkdownLinkFormat,
            sourceUrl: outerLink ?? link,
            saveSourceUrl: settings.saveSourceUrl,
          });

          return [replp, imageTag, bareImageTag];
        } else {
          return null;
        }
      } catch (error) {
        if (error.message === "File already exists.") {
          // file was created by a concurrent operation — not an error
        } else {
          throw error;
        }
      }

      return null;
    } catch (error) {
      logError("Image processing failed: " + String(error), false);
      return null;
    }
  }

  return processImageTag;
}

export async function getRDir(
  noteFile: TFile,
  settings: ISettings,
  fileName: string,
  link: string = undefined
): Promise<any> {
  let pathWiki = "";
  let pathMd = "";
  let pathMdAngle = "";

  const notePath = normalizePath(noteFile.parent.path);
  const parsedPath = path.parse(normalizePath(fileName));

  const parsedPathE = {
    parentd: path.basename(parsedPath["dir"]),
    basen: parsedPath["name"] + parsedPath["ext"],
    lnkurid: path.basename(decodeURI(link)),
    pathuri: encodeURI(normalizePath(fileName)),
  };

  switch (settings.pathInTags) {
    case "baseFileName":
      pathWiki = pathMd = pathMdAngle = parsedPathE["basen"];
      break;
    case "onlyRelative":
      pathWiki = pathJoin([
        path.relative(path.sep + notePath, path.sep + parsedPath["dir"]),
        parsedPathE["basen"],
      ]);
      pathMd = encodeURI(pathWiki);
      pathMdAngle = pathWiki;
      break;
    case "fullDirPath":
      pathWiki = normalizePath(fileName);
      pathMd = parsedPathE["pathuri"];
      pathMdAngle = pathWiki;
      break;
    default:
      pathWiki = fileName;
      pathMd = parsedPathE["pathuri"];
      pathMdAngle = pathWiki;
  }
  return {
    pathWiki: pathWiki,
    pathMd: pathMd,
    pathMdAngle: pathMdAngle || pathWiki,
    parsedPathE: parsedPathE,
  };
}

export async function getMDir(
  app: App,
  noteFile: TFile,
  settings: ISettings,
  defaultdir: boolean = false,
  unique: string = ""
): Promise<string> {
  const current_date = moment().format(settings.DateFormat);
  const obsmediadir = safeGetConfig(app.vault, "attachmentFolderPath", "./") as string;
  const mediadir = settings.mediaRootDir;
  let attdir = settings.saveAttE;
  if (defaultdir) {
    attdir = "";
  }
  let root = "/";
  const pathCtx: FileNameCtx = {
    notename: noteFile.basename,
    unique: unique,
    date: current_date,
  };

  switch (attdir) {
    case "inFolderBelow":
      root = renderNameTemplate(mediadir, pathCtx, "path");
      break;

    case "nextToNoteS":
      root = pathJoin([
        noteFile.parent.path,
        renderNameTemplate(mediadir, pathCtx, "path"),
      ]);
      break;

    default:
      root =
        obsmediadir === "/"
          ? obsmediadir
          : obsmediadir === "./"
          ? pathJoin([noteFile.parent.path])
          : obsmediadir.match(/\.\/.+/g) !== null
          ? pathJoin([noteFile.parent.path, obsmediadir.replace("./", "")])
          : (root = normalizePath(obsmediadir));
  }

  return trimAny(root, ["/", "\\"]);
}

function acceptedExt(fileExt: string, settings: ISettings): boolean {
  if (fileExt == "unknown" && !settings.downUnknown) {
    return false;
  }
  return !settings.ignoredExt.split("|").includes(fileExt);
}

function fileNameCtx(
  link: string,
  contentData: ArrayBuffer,
  ctx: FileNameCtx
): FileNameCtx {
  const parsedUrl = new URL(link);
  let rawName = parsedUrl.pathname;
  try {
    rawName = decodeURI(parsedUrl.pathname);
  } catch (e) {
    // use undecoded pathname if URI is malformed
  }
  const originalname = rawName.endsWith("/") ? "" : path.parse(rawName).name;

  return {
    ...ctx,
    md5: md5Sig(extractSamples(contentData)),
    originalname: originalname,
    unique: Math.random().toString(16).slice(2),
  };
}

//file name (without extension) rendered from the FileNameTemplate setting
function templateBaseName(
  link: string,
  contentData: ArrayBuffer,
  settings: ISettings,
  ctx: FileNameCtx
): string {
  return renderNameTemplate(
    settings.FileNameTemplate,
    fileNameCtx(link, contentData, ctx),
    "file"
  );
}

async function chooseFileName(
  adapter: DataAdapter,
  dir: string,
  link: string,
  contentData: ArrayBuffer,
  settings: ISettings,
  ctx: FileNameCtx = {}
): Promise<{ fileName: string; needWrite: boolean }> {
  const parsedUrl = new URL(link);
  let fileExt = await getFileExt(contentData, parsedUrl.pathname);
  logError(
    "file: " + link + " content size: " + contentData.byteLength + " bytes, ext: " + fileExt,
    false
  );

  if (!acceptedExt(fileExt, settings)) {
    return { fileName: "", needWrite: false };
  }

  const nameCtx = fileNameCtx(link, contentData, ctx);
  const baseName = renderNameTemplate(
    settings.FileNameTemplate,
    nameCtx,
    "file"
  );

  const { fileName, needWrite } = await resolveUniqueName(
    adapter,
    dir,
    baseName,
    fileExt,
    nameCtx.md5,
    { kind: "data", data: contentData }
  );

  logError("File name: " + fileName, false);
  if (!fileName) {
    throw new Error("Failed to generate file name for media file.");
  }

  return { fileName, needWrite };
}

export function NoteContentReplacer(NoteData: string, Patterns: object) {}

//frontmatter block only: from the leading "---" line up to and including the closing "---" line
const FRONTMATTER_SPLIT_PATTERN =
  /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function splitFrontmatter(content: string): [string, string] {
  const match = content.match(FRONTMATTER_SPLIT_PATTERN);
  if (!match) {
    return ["", content];
  }
  return [content.slice(0, match[0].length), content.slice(match[0].length)];
}

export function getFrontmatterSource(fmPart: string): string {
  if (!fmPart) {
    return "";
  }
  const match = fmPart.match(/^[ \t]*source[ \t]*:[ \t]*(.*)$/im);
  if (!match) {
    return "";
  }
  return match[1]
    .trim()
    .replace(/^['"](.*)['"]$/, "$1")
    .trim();
}

export interface FrontMatterEmbed {
  key: string;
  match: string;
  link: string;
}

export interface FrontMatterEmbeds {
  files: FrontMatterEmbed[];
  urls: FrontMatterEmbed[];
}

export async function FrontMatterParser(
  app: Plugin,
  noteFile: TFile,
  SearchPattern: Array<RegExp>
): Promise<FrontMatterEmbeds> {
  const FrontMatterEmbeds: FrontMatterEmbeds = { files: [], urls: [] };

  await app.app.fileManager.processFrontMatter(
    noteFile,
    (frontmatter: object): object => {
      if (!frontmatter) {
        return FrontMatterEmbeds;
      }

      Object.entries(frontmatter).forEach(([key, value]) => {
        for (const reg_p of SearchPattern) {
          //a /g regex keeps lastIndex after .test() and would miss the next value
          reg_p.lastIndex = 0;
          const m = reg_p.exec(String(value));
          if (m !== null) {
            const LocLinkfound = m.groups?.loclink;
            const UrlLinkfound = m.groups?.urllink;

            if (LocLinkfound != undefined) {
              const FileBaseName = CtagsBrcks(LocLinkfound);
              const MDMatch = CtagsWhS(m[0]);
              FrontMatterEmbeds.files.push({
                key: key,
                match: MDMatch,
                link: FileBaseName,
              });
            }
            if (UrlLinkfound != undefined) {
              const FileBaseName = CtagsBrcks(UrlLinkfound);
              const MDMatch = CtagsWhS(m[0]);
              FrontMatterEmbeds.urls.push({
                key: key,
                match: MDMatch,
                link: FileBaseName,
              });
            }
          }
        }
      });
    }
  );

  return FrontMatterEmbeds;
}
