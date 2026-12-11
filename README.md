# Obsidian Local Images Plus

> **📱 Mobile support:** The plugin works on Obsidian Mobile (Android & iOS). If you encounter any problems, please report them in [Issues](https://github.com/Sergei-Korneev/obsidian-local-images-plus/issues).

Obsidian Local Images Plus is a plugin for [Obsidian](https://obsidian.md/) 

***

**By using this software, you accept all terms and agree to the [license agreement](https://github.com/Sergei-Korneev/obsidian-local-images-plus/blob/main/LICENSE).**

**The author of this software is not obligated to provide any form of support and assumes no liability.**

***

 

## Main features of the plugin include:

- Downloading media files from copied/pasted content of web pages
- Localizing media files from copied/pasted content of word / Open Office documents
- Downloading any filetypes from web
- Saving attachments next to note in folder named after  note
- Downloading files embedded in markdown tags from web to vault 
- Downloading individual remote images via context menu (right-click → Download this image)
- Saving base64 embedded images to vault
- Inline SVG support: extracting SVG blocks, saving them as `.svg` files, and embedding them in notes
- Flexible file naming with templates (${md5}, ${md5:N}, ${originalname}, ${notename}, ${date}, ${unique})
- Converting PNG images to JPEG images with various quality
- Attachments de-duplication by using MD5 hashing algorithm
- Removing orphaned attachments from vault
- Optional: uploading downloaded media to an S3-compatible bucket instead of the vault (see below)



## Installation

**IMPORTANT: BEFORE INSTALLING THE NEW VERSION, DELETE ALL PREVIOUS VERSIONS OF THIS PLUGIN FROM `MYVAULT/.obsidian/plugins/`**

- Download the latest version from [GitHub](https://github.com/Sergei-Korneev/obsidian-local-images-plus) / [GitHub page](https://sergei-korneev.github.io/obsidian-local-images-plus). [Read release notes](https://github.com/Sergei-Korneev/obsidian-local-images-plus/releases).
- Remove obsidian-local-images plugin to avoid any conflicts.
- Extract the archive into your Obsidian vault (e.g. Myvault/.obsidian/plugins)
- Restart Obsidian.
- Or install from "Obsidian Community Plugins"
- Open "Community plugins" dialog and change plugin settings at will.
- Enjoy


## Updating

- Update the plugin from Obsidian settings and restart Obsidian


```

This plugin has known compatibility issues with the following plugins:

* Paste Image Rename

* Pretty BibTex

```


## Usage

Just copy any web content, Word/Open Office content and paste it into your regular note or a note in canvas.

This plugin also handles all attachments (screenshots/drag-and-drop for files/audio records).




![img](docs/exampleimage.gif?raw=true)

Use it in the command/menu mode or in automatic mode (toggle "Automatic processing" option in the settings):


![img](docs/commands.png?raw=true)


![img](docs/menuex.png?raw=true)


```Localize attachments for the current note (plugin folder)``` - your active note will be processed and attachments will be saved in the folder preconfigured in the plugin settings. 

or

```Localize attachments for the current note (Obsidian folder)``` - your active note will be processed and attachments will be saved in the folder preconfigured in the Obsidian settings.

or


```Localize attachments for all your notes (plugin folder)``` - will be processed all the pages in your vault, that corresponds to **Include** parameter in the plugin's settings and attachments will be saved in the folder(s) preconfigured in the plugin settings.



**NOTE: This plugin can change all your notes at once, so you should consider doing backups of your files periodically.**

You can also insert any file e.g:

```![mypdf](http://mysite/mypdf.pdf)```

```![mylocalfile](file:///mylinuxdisk/mysong.mp3)```

Files will be copied or downloaded to your attachments folder.

![img](docs/examplepdf.gif?raw=true)

**NOTE: I would not recommend to use this plugin for copying really big files, since buffered reading from disk not implemented yet.**

This plugin also allows you to remove unused attachments by running commands:

```Remove all orphaned attachments (Plugin folder)```

and

```Remove all orphaned attachments (Obsidian folder)```

The first one searches orphans in the folder next to the active note, while the second one searches all unused attachments for all your notes. (this requires you to set some root subfolder in Obsidian settings)


All attachment names are generated according to MD5, therefore they are pretty unique within the vault.        

This means you can place an attachment file anywhere within your vault, replace the absolute path in a tag with the file name and Obsidian will still show it in your note.
 


### Optional: S3 storage

Settings → Local Images Plus → **S3 storage**. When enabled, downloaded media is
uploaded to an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Garage, ...)
instead of being saved into the vault, and the link in the note points to the
object's public URL, e.g. `![img](https://img.example.com/3f5a...e1.png)`.
Off by default; nothing changes while it is disabled.

- **Connection**: endpoint URL, region, bucket, path-style or virtual-hosted
  addressing, access key ID, secret access key, optional session token.
  Requests are signed with AWS Signature V4 (WebCrypto, no SDK) and sent with
  Obsidian's `requestUrl`. A warning is shown for plain `http://` endpoints.
- **Public URL base**: what is written into notes in front of the object key
  (CDN, website endpoint, public bucket URL). Empty = the endpoint URL.
- **Object names**: `sha256` of the content (default): the same file is stored
  once, an existing identical object is linked without uploading again. Or the
  file name template; a `_<hash>` suffix is added if a different file already
  has that name.
- **Verification**: the payload hash is signed, so the server rejects a
  corrupted upload; after the upload a HEAD request must confirm size and
  checksum before the note is changed.
- **If the upload fails**: save into the vault as usual (default) or leave the
  original link unchanged. The link is never lost.
- **Folders uploaded to S3**: ordered rules, first match wins. Empty = every
  note uses the default bucket. `Folder` uses the default bucket,
  `Folder => local` keeps saving into the vault,
  `Folder => bucket [public URL base] [key prefix]` uses another bucket with the
  same credentials, `*` matches every note. Notes that match no rule are saved
  into the vault. The excluded-folders setting still applies.
- Links that already point at a configured bucket are never downloaded again.
- **Test connection** uploads, checks and deletes a small probe object.

**Where the secret is kept**: the secret access key and session token are *not*
stored in the plugin's `data.json` (which is inside the vault and gets synced).
On Obsidian 1.11.4+ they go into Obsidian's keychain (Settings → Keychain);
on older versions into this device's local storage (not synced, not in the
vault, but not encrypted either). Enter the secret once on every device; a
device without it falls back to the setting above. Give the key the least
privileges possible (write to that one bucket).

Inline SVG blocks are still saved into the vault.


## Donations

Share your  wishes and ideas about this software or buy me a coffee (or hot chocolate)

<a href="https://www.buymeacoffee.com/sergeikorneev" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="60" width="217"></a>

## Credits

[niekcandaele's](https://github.com/niekcandaele/obsidian-local-images)

[aleksey-rezvov](https://github.com/aleksey-rezvov/obsidian-local-images)


## Build from source
```
npm run build
npm run dev
```
