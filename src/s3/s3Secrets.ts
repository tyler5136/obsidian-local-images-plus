/*
 * Device-local storage for the S3 secret access key (and optional session token).
 *
 * The secret must never go into data.json: that file lives inside the vault and
 * is synced (Obsidian Sync, git, Syncthing, ...). Preference order:
 *   1. app.secretStorage   (Obsidian >= 1.11.4, the "Keychain" in settings)
 *   2. app.loadLocalStorage / saveLocalStorage (Obsidian >= 1.8.7, per vault + device)
 *   3. window.localStorage with a vault-scoped key (older versions)
 * 2 and 3 are plain browser localStorage of this device: not synced and not in
 * the vault, but not encrypted at rest either.
 */
import type { App } from "obsidian";

export const S3_SECRET_KEY_ID = "local-images-plus-s3-secret-key";
export const S3_SESSION_TOKEN_ID = "local-images-plus-s3-session-token";

interface SecretStorageLike {
  setSecret(id: string, secret: string): void;
  getSecret(id: string): string | null;
}

export type SecretBackend = "keychain" | "localStorage";

function secretStorage(app: App): SecretStorageLike | null {
  const s = (app as any)?.secretStorage;
  return s && typeof s.getSecret === "function" && typeof s.setSecret === "function"
    ? (s as SecretStorageLike)
    : null;
}

export function secretBackend(app: App): SecretBackend {
  return secretStorage(app) ? "keychain" : "localStorage";
}

function vaultScopedKey(app: App, id: string): string {
  const name = (app as any)?.vault?.getName?.() ?? "";
  return `${id}:${name}`;
}

export function getSecret(app: App, id: string): string {
  try {
    const ss = secretStorage(app);
    if (ss) return ss.getSecret(id) ?? "";
    const a = app as any;
    if (typeof a.loadLocalStorage === "function") {
      return a.loadLocalStorage(id) ?? "";
    }
    return window.localStorage.getItem(vaultScopedKey(app, id)) ?? "";
  } catch (e) {
    return "";
  }
}

//an empty value removes the secret
export function setSecret(app: App, id: string, value: string): void {
  const ss = secretStorage(app);
  if (ss) {
    ss.setSecret(id, value ?? "");
    return;
  }
  const a = app as any;
  if (typeof a.saveLocalStorage === "function") {
    a.saveLocalStorage(id, value ? value : null);
    return;
  }
  const k = vaultScopedKey(app, id);
  if (value) window.localStorage.setItem(k, value);
  else window.localStorage.removeItem(k);
}
