---
"@expo/serve-sim": patch
---

Install the app from a `.tar.gz` archive that holds the app's contents at its root, as EAS does. Before, serve-sim installed a watch app nested in it, or refused the archive. The archive search now skips dot folders, AppleDouble `._*` files and `__MACOSX` folders, as EAS does. An app only in a dot folder, such as `.build/…/MyApp.app`, still installs, but an archive with only `__MACOSX/MyApp.app` is now refused. Errors now say when an archive has no app or names the apps when it has several.
