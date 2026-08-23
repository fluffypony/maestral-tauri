import type { StorageProvider } from "../api/contracts";

interface ProviderAuthApi {
  setProvider(provider: StorageProvider): Promise<void>;
  getAuthUrl(): Promise<string>;
  link(code: string | null, allowPlaintextKeyring: boolean): Promise<number>;
}

type OpenExternalUrl = (url: string) => Promise<void>;

export function providerLabel(provider: StorageProvider): string {
  return provider === "dropbox" ? "Dropbox" : "Google Drive";
}

export function providerUsesAuthCode(provider: StorageProvider): boolean {
  return provider === "dropbox";
}

export async function openProviderAuth(
  api: ProviderAuthApi,
  provider: StorageProvider,
  openExternalUrl: OpenExternalUrl,
): Promise<void> {
  await api.setProvider(provider);
  await openExternalUrl(await api.getAuthUrl());
}

export async function linkProviderAccount(
  api: ProviderAuthApi,
  provider: StorageProvider,
  code: string,
  allowPlaintextKeyring: boolean,
  openExternalUrl: OpenExternalUrl,
): Promise<number> {
  if (provider === "google_drive") {
    await openProviderAuth(api, provider, openExternalUrl);
  } else {
    await api.setProvider(provider);
  }
  return api.link(providerUsesAuthCode(provider) ? code : null, allowPlaintextKeyring);
}

export function looksLikeOfficialDropboxFolder(path: string): boolean {
  const name = path.replaceAll("\\", "/").replace(/\/$/, "").split("/").pop() ?? "";
  return /^Dropbox(?: \((?:Personal|Business)\))?$/i.test(name);
}
