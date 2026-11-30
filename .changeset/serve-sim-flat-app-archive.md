---
"@expo/serve-sim": patch
---

Install the app from a `.tar.gz` archive that holds the app's contents at its root, as EAS does. Before, serve-sim installed a watch app nested in it, or refused the archive. A root `Info.plist` must be a readable XML or binary plist; otherwise the install fails, also when the app sits in a folder such as `Payload/`, where serve-sim used to install `Payload/Main.app`. The archive search skips dot folders, AppleDouble `._*` files and `__MACOSX` folders, as EAS does. An app only in a dot folder, such as `.build/…/MyApp.app`, still installs, but an archive whose only app is in `__MACOSX/` or in a `._*` folder is now refused. Archive names that differ only in case or Unicode normalization are refused. Errors now say when an archive has no app, or quote the apps when it has several.
