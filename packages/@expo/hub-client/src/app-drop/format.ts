// Shared by HubClient, the serve-sim preview and the serve-sim host.
export const UNSUPPORTED_INSTALL_FORMAT =
  "Simulator installs require a Simulator .app bundle or .tar.gz/.tgz archive. Device .ipa builds and .zip archives are not supported.";

export function isUnsupportedAppArchive(name: string): boolean {
  return /\.(?:ipa|zip)$/i.test(name);
}

/** A file name that the drop clients upload as a Simulator app archive. */
export function isAppArchiveName(name: string): boolean {
  return /\.(?:tar\.gz|tgz)$/i.test(name);
}

/** Starts the error of an `app.install` with `launch` that installed the app but could not open it. */
export const APP_NOT_OPENED = "The app was installed but did not open.";
