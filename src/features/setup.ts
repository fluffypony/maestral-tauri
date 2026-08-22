export function looksLikeOfficialDropboxFolder(path: string): boolean {
  const name = path.replaceAll("\\", "/").replace(/\/$/, "").split("/").pop() ?? "";
  return /^Dropbox(?: \((?:Personal|Business)\))?$/i.test(name);
}
