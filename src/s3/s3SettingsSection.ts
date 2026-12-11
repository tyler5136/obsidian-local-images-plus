/*
 * Settings panel for the optional S3 destination.
 */
import { App, Setting } from "obsidian";
import type LocalImagesPlugin from "../main";
import { translate } from "../i18n";
import { isPlainHttp, parseS3Rules } from "./s3Target";
import {
  getSecret,
  setSecret,
  secretBackend,
  S3_SECRET_KEY_ID,
  S3_SESSION_TOKEN_ID,
} from "./s3Secrets";
import { testS3Connection, resetMissingCredentialsNotice } from "./s3Destination";

//a masked input that writes straight to device storage and never shows the stored value
function secretSetting(
  app: App,
  el: HTMLElement,
  name: string,
  desc: string,
  id: string
): void {
  const stored = () => getSecret(app, id).length > 0;
  const setting = new Setting(el).setName(name).setDesc(desc);
  setting.addText((text) => {
    text.inputEl.type = "password";
    text.inputEl.autocomplete = "off";
    text.setPlaceholder(
      stored() ? translate("stored on this device (hidden)") : translate("not set")
    );
    text.inputEl.addEventListener("change", () => {
      const v = text.getValue().trim();
      if (!v) return;
      setSecret(app, id, v);
      resetMissingCredentialsNotice();
      text.setValue("");
      text.setPlaceholder(translate("stored on this device (hidden)"));
    });
  });
  setting.addExtraButton((b) =>
    b
      .setIcon("trash")
      .setTooltip(translate("Remove from this device"))
      .onClick(() => {
        setSecret(app, id, "");
        const input = setting.controlEl.querySelector("input");
        if (input) input.placeholder = translate("not set");
      })
  );
}

export function displayS3Settings(el: HTMLElement, plugin: LocalImagesPlugin): void {
  const app = plugin.app;
  const s = plugin.settings;

  el.createEl("p", {
    cls: "setting-item-description",
    text: translate(
      "Optional: upload downloaded media to an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Garage, ...) instead of saving it into the vault. The link in the note points to the object's public URL. Files are named by the sha256 of their content, so the same file is uploaded only once."
    ),
  });

  new Setting(el)
    .setName(translate("Upload to S3"))
    .setDesc(
      translate(
        "When enabled, new attachments of the notes selected below are uploaded to the bucket. When disabled, nothing changes."
      )
    )
    .addToggle((t) =>
      t.setValue(s.s3Enabled).onChange(async (v) => {
        s.s3Enabled = v;
        await plugin.saveSettings();
      })
    );

  const httpWarn = el.createEl("p", { cls: "setting-item-description mod-warning" });
  const updateHttpWarn = () => {
    httpWarn.setText(
      isPlainHttp(s.s3Endpoint)
        ? translate(
            "Warning: the endpoint uses plain http. Request signatures cannot be forged, but uploads are not encrypted in transit. Use https unless the endpoint is on a trusted network."
          )
        : ""
    );
  };

  new Setting(el)
    .setName(translate("Endpoint URL"))
    .setDesc(
      translate(
        "S3 API endpoint, e.g. https://s3.eu-central-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com or http://192.168.1.10:3900"
      )
    )
    .addText((t) =>
      t
        .setPlaceholder("https://s3.amazonaws.com")
        .setValue(s.s3Endpoint)
        .onChange(async (v) => {
          s.s3Endpoint = v.trim();
          updateHttpWarn();
          await plugin.saveSettings();
        })
    );
  el.appendChild(httpWarn);
  updateHttpWarn();

  new Setting(el)
    .setName(translate("Region"))
    .setDesc(translate("Signing region, e.g. us-east-1 (R2: auto, Garage: garage)."))
    .addText((t) =>
      t.setValue(s.s3Region).onChange(async (v) => {
        s.s3Region = v.trim();
        await plugin.saveSettings();
      })
    );

  new Setting(el)
    .setName(translate("Path-style addressing"))
    .setDesc(
      translate(
        "On: https://endpoint/bucket/key (MinIO, Garage, most self-hosted). Off: https://bucket.endpoint/key (virtual-hosted style)."
      )
    )
    .addToggle((t) =>
      t.setValue(s.s3PathStyle).onChange(async (v) => {
        s.s3PathStyle = v;
        await plugin.saveSettings();
      })
    );

  new Setting(el)
    .setName(translate("Bucket"))
    .setDesc(translate("Default bucket."))
    .addText((t) =>
      t.setValue(s.s3Bucket).onChange(async (v) => {
        s.s3Bucket = v.trim();
        await plugin.saveSettings();
      })
    );

  new Setting(el)
    .setName(translate("Key prefix"))
    .setDesc(translate("Optional folder inside the bucket, e.g. obsidian/"))
    .addText((t) =>
      t.setValue(s.s3KeyPrefix).onChange(async (v) => {
        s.s3KeyPrefix = v.trim();
        await plugin.saveSettings();
      })
    );

  new Setting(el)
    .setName(translate("Public URL base"))
    .setDesc(
      translate(
        "URL written into notes in front of the object key, e.g. https://img.example.com/ (CDN, website endpoint or public bucket URL). Empty: the endpoint URL of the object is used, which needs public read access."
      )
    )
    .addText((t) =>
      t
        .setPlaceholder("https://img.example.com/")
        .setValue(s.s3PublicUrlBase)
        .onChange(async (v) => {
          s.s3PublicUrlBase = v.trim();
          await plugin.saveSettings();
        })
    );

  new Setting(el)
    .setName(translate("Access key ID"))
    .addText((t) =>
      t.setValue(s.s3AccessKeyId).onChange(async (v) => {
        s.s3AccessKeyId = v.trim();
        await plugin.saveSettings();
      })
    );

  const where =
    secretBackend(app) === "keychain"
      ? translate("Stored in Obsidian's keychain on this device, not in the plugin settings, so it is not synced with the vault. Enter it once on every device.")
      : translate("Stored in this device's local storage, not in the plugin settings, so it is not synced with the vault. Enter it once on every device. Update Obsidian to 1.11.4+ to use its keychain instead.");

  secretSetting(app, el, translate("Secret access key"), where, S3_SECRET_KEY_ID);
  secretSetting(
    app,
    el,
    translate("Session token (optional)"),
    translate("Only for temporary credentials (STS)."),
    S3_SESSION_TOKEN_ID
  );

  new Setting(el)
    .setName(translate("Object names"))
    .setDesc(
      translate(
        "sha256: name = content hash, identical files are stored once. File name template: use the template from 'Note settings' (a _<hash> suffix is added if a different file already has that name)."
      )
    )
    .addDropdown((d) =>
      d
        .addOption("sha256", "sha256")
        .addOption("template", translate("File name template"))
        .setValue(s.s3KeyNaming)
        .onChange(async (v) => {
          s.s3KeyNaming = v as "sha256" | "template";
          await plugin.saveSettings();
        })
    );

  new Setting(el)
    .setName(translate("If the upload fails"))
    .addDropdown((d) =>
      d
        .addOption("local", translate("Save into the vault as usual"))
        .addOption("keep", translate("Leave the original link unchanged"))
        .setValue(s.s3OnFailure)
        .onChange(async (v) => {
          s.s3OnFailure = v as "local" | "keep";
          await plugin.saveSettings();
        })
    );

  const rulesSetting = new Setting(el)
    .setName(translate("Folders uploaded to S3"))
    .setDesc(
      translate(
        "One rule per line, first match wins. Empty: all notes use the default bucket. 'Folder' uses the default bucket, 'Folder => local' keeps saving into the vault, 'Folder => bucket [public URL base] [key prefix]' uses another bucket with the same credentials, '*' matches every note. Notes that match no rule are saved into the vault. The excluded folders setting still applies."
      )
    )
    .addTextArea((t) => {
      t.setPlaceholder("Work/Images\nWork/Archive => local\n* => other-bucket https://cdn.example.com/ obsidian/")
        .setValue(s.s3FolderRules)
        .onChange(async (v) => {
          s.s3FolderRules = v;
          rulesInfo.setText(
            translate("{p} rule(s)", [String(parseS3Rules(v).length)])
          );
          await plugin.saveSettings();
        });
      t.inputEl.rows = 5;
      t.inputEl.cols = 40;
    });
  const rulesInfo = rulesSetting.descEl.createDiv();

  new Setting(el)
    .setName(translate("Already stored URLs"))
    .setDesc(
      translate(
        "One URL prefix per line (e.g. another bucket's public URL). Links starting with one of these are treated as already stored and are never downloaded or uploaded again."
      )
    )
    .addTextArea((t) => {
      t.setPlaceholder("https://img.example.com/")
        .setValue(s.s3KnownUrlBases)
        .onChange(async (v) => {
          s.s3KnownUrlBases = v;
          await plugin.saveSettings();
        });
      t.inputEl.rows = 3;
      t.inputEl.cols = 40;
    });
  rulesInfo.setText(
    translate("{p} rule(s)", [String(parseS3Rules(s.s3FolderRules).length)])
  );

  const result = el.createEl("pre", { cls: "s3-test-result" });
  new Setting(el)
    .setName(translate("Test connection"))
    .setDesc(
      translate(
        "Uploads, checks and deletes a small probe object in every configured bucket."
      )
    )
    .addButton((b) =>
      b.setButtonText(translate("Test")).onClick(async () => {
        b.setDisabled(true);
        result.setText(translate("Testing..."));
        try {
          const r = await testS3Connection(app, plugin.settings);
          result.setText((r.ok ? "OK\n" : "FAILED\n") + r.steps.join("\n"));
        } finally {
          b.setDisabled(false);
        }
      })
    );
  el.appendChild(result);
}
