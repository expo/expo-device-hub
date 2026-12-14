import { existsSync } from "node:fs";
import { locateCameraDylib, locateCameraHelper } from "../../capabilities/camera/assets";
import { locateMicDylib, locateMicHelper } from "../../capabilities/mic/assets";
import { locatePasteboardTool } from "../../capabilities/clipboard/pasteboard";
import { locatePasteboardReaderDylib } from "../../capabilities/clipboard/definition";
import { locateAddon, locateProxyDylib } from "../../capabilities/network-capture/assets";
import { serveSimVersion } from "../../capabilities/network-capture/version";
import {
  capabilityAssetBaseDir,
  capabilityLoaderDir,
  capabilityLoaderPath,
} from "../../capabilities/runtime/assets";

console.log(
  JSON.stringify({
    base: capabilityAssetBaseDir(),
    directory: capabilityLoaderDir(),
    path: capabilityLoaderPath(),
    exists: existsSync(capabilityLoaderPath()),
    pasteboardTool: locatePasteboardTool(),
    pasteboardReader: locatePasteboardReaderDylib(),
    networkDylib: locateProxyDylib(),
    networkAddon: locateAddon(),
    cameraDylib: locateCameraDylib(),
    cameraHelper: locateCameraHelper(),
    micDylib: locateMicDylib(),
    micHelper: locateMicHelper(),
    version: serveSimVersion(),
  }),
);
