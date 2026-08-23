import type { StorageProvider } from "../api/contracts";

interface ProviderAuthApi {
  setProvider(provider: StorageProvider): Promise<void>;
  configureEncryption(remotePath: string, cachePath?: string): Promise<void>;
  disableEncryption(): Promise<void>;
  getAuthUrl(): Promise<string>;
  link(code: string | null, allowPlaintextKeyring: boolean): Promise<number>;
}

type OpenExternalUrl = (url: string) => Promise<void>;

export type RemoteProtection =
  | { mode: "standard" }
  | { mode: "cryptomator"; vaultPath: string; cachePath?: string };

export type VaultSetupMode = "create" | "attach";

export const DEFAULT_REMOTE_VAULT_PATH = "/Maestral Vault";

export function providerLabel(provider: StorageProvider): string {
  return provider === "dropbox" ? "Dropbox" : "Google Drive";
}

export function providerUsesAuthCode(provider: StorageProvider): boolean {
  return provider === "dropbox";
}

export function validRemoteVaultPath(path: string): boolean {
  if (path === "/" || !path.startsWith("/") || path.endsWith("/") || path.includes("\\")) {
    return false;
  }
  if ([...path].some((character) => character < " " || character === "\u007f")) {
    return false;
  }
  return path
    .slice(1)
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function validateVaultPassword(
  mode: VaultSetupMode,
  password: string,
  confirmation: string,
): string {
  if (!password) return "Enter the vault password.";
  if (mode === "create" && password !== confirmation) {
    return "The passwords do not match.";
  }
  return "";
}

export async function prepareProviderAccount(
  api: ProviderAuthApi,
  provider: StorageProvider,
  protection: RemoteProtection,
): Promise<void> {
  await api.setProvider(provider);
  if (protection.mode === "cryptomator") {
    if (!validRemoteVaultPath(protection.vaultPath)) {
      throw new TypeError("The remote vault path is not valid");
    }
    await api.configureEncryption(protection.vaultPath, protection.cachePath);
  } else {
    await api.disableEncryption();
  }
}

export async function openProviderAuth(
  api: ProviderAuthApi,
  provider: StorageProvider,
  protection: RemoteProtection,
  openExternalUrl: OpenExternalUrl,
): Promise<void> {
  await prepareProviderAccount(api, provider, protection);
  await openExternalUrl(await api.getAuthUrl());
}

export async function linkProviderAccount(
  api: ProviderAuthApi,
  provider: StorageProvider,
  protection: RemoteProtection,
  code: string,
  allowPlaintextKeyring: boolean,
  openExternalUrl: OpenExternalUrl,
): Promise<number> {
  if (provider === "google_drive") {
    await openProviderAuth(api, provider, protection, openExternalUrl);
  } else {
    await prepareProviderAccount(api, provider, protection);
  }
  return api.link(providerUsesAuthCode(provider) ? code : null, allowPlaintextKeyring);
}

export function looksLikeOfficialDropboxFolder(path: string): boolean {
  const name = path.replaceAll("\\", "/").replace(/\/$/, "").split("/").pop() ?? "";
  return /^Dropbox(?: \((?:Personal|Business)\))?$/i.test(name);
}
