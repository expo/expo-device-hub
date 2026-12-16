// Shared by HubClient, the serve-sim preview and the serve-sim host's install worker.
export const UNSUPPORTED_INSTALL_FORMAT =
  "Simulator installs require a Simulator .app bundle or .tar.gz/.tgz archive. Device .ipa builds and .zip archives are not supported.";

export function isUnsupportedAppArchive(name: string): boolean {
  return /\.(?:ipa|zip)$/i.test(name);
}

/** A file name that the drop clients upload as a Simulator app archive. */
export function isAppArchiveName(name: string): boolean {
  return /\.(?:tar\.gz|tgz)$/i.test(name);
}
