# @expo/hub-client

Render live iOS simulators and Android emulators in a React app. Connect through
[Expo Device Hub](https://github.com/expo/expo-device-hub), show the device with
`DeviceScreen`, and send touch, keyboard, and device controls.

## Requirements

- A running Expo Device Hub server. Either start an Expo app that has the
  `expo-device-hub` DevTools plugin installed, or run `npx expo-device-hub` standalone.
  The provider connects to the Hub's `/vendor/serve-sim` and `/vendor/serve-emu` routes.
- React 18 or newer.
- A browser to show the video and send input.

## Install

```sh
npm install @expo/hub-client
```

## Connect to a device

Wrap your screen, controls and metrics in `DeviceClientProvider`. They share one
connection, and each component reads the client properties it needs.

### Add the provider

Wrap the components that need the device connection. The components below all use this
provider:

```tsx
import { DeviceClientProvider } from "@expo/hub-client";

export function LiveSession({ udid }: { udid: string }) {
  return (
    <DeviceClientProvider
      key={udid}
      platform="ios"
      options={{
        baseUrl: "http://localhost:3400/vendor/serve-sim",
        device: udid,
        streamMode: "webrtc",
      }}
    >
      <Screen />
      <Controls />
      <Cpu />
    </DeviceClientProvider>
  );
}
```

For Android, use `platform="android"`, your serve-emu URL, and an adb serial such as
`'emulator-5554'` for `device`.

When using the Expo DevTools plugin, the server URL includes
`/_expo/plugins/expo-device-hub` before `/vendor/serve-sim` or `/vendor/serve-emu`.

`streamMode` is required: `'mjpeg'`, `'h264'`, or `'webrtc'`. iOS supports all three.
Android maps a mode it cannot serve to one it can.

Use one provider per session. When switching sessions, set its `key` to the session ID
so the old connection closes. Set `options.enabled` to `false` to disconnect, or use
`platform={null}` while no device is selected.

### Read state and controls

Destructure everything you need from one `useDeviceClient()` call:

```tsx
import { useDeviceClient } from "@expo/hub-client";

function Controls() {
  const { status, pressButton, rotate, reload } = useDeviceClient();
  const connected = status === "streaming";

  return (
    <div>
      <span>{status}</span>
      <button disabled={!connected} onClick={() => pressButton("home")}>
        Home
      </button>
      <button disabled={!connected} onClick={rotate}>
        Rotate
      </button>
      <button disabled={!connected} onClick={reload}>
        Reload
      </button>
    </div>
  );
}
```

Status and control changes update this component. FPS, metrics, and log changes do not.
Status can be `'idle'`, `'connecting'`, `'reconnecting'`, `'streaming'` or `'error'`.
`'connecting'` means that the screen has not shown a frame yet: show loading UI. It becomes
`'error'` after 30 seconds without a frame, and the client continues to retry. After the
first frame, a lost stream is `'reconnecting'`: the last frame stays, so show no loading UI.
On iOS, a reconnect that lasts 30 seconds becomes `'error'`, and the client continues to retry.
`framePresented` tells whether the screen has shown a frame. A new device, server, token,
transport, or display surface starts again at `'connecting'`. Read `error` for the last
failure message.

### Read device settings

`deviceSettingsStatus` reports settings availability on both platforms, independently
of video and app activity. It is `'idle'` while disabled, `'loading'` during discovery
and the first read, then `'ready'` or `'error'`. Settings reads time out after five
seconds; `'ready'` can include empty settings.

```tsx
import { useDeviceClient } from "@expo/hub-client";

function DeviceSettingsSummary() {
  const { deviceSettingsStatus, deviceSettings } = useDeviceClient();
  if (deviceSettingsStatus === "idle") return null;
  if (deviceSettingsStatus === "loading") return <span>Loading settings…</span>;
  if (deviceSettingsStatus === "error") return <span>Settings unavailable</span>;

  return <span>Appearance: {deviceSettings?.appearance ?? "Unavailable"}</span>;
}
```

Failed refreshes report `'error'` and retain cached values. Use `'ready'` to enable
controls; recovery restores it without showing the initial loading state again.

### Show the screen

Use `useDeviceScreenClient` with `DeviceScreen`. It follows screen and input changes
without updating for metrics or logs.
`DeviceScreen` fills its parent, so give the parent a size and `position: relative`.
`displayScreen` gives you the screen size after accounting for rotation.
`DeviceScreen` draws no background, loading state, or error: draw them yourself, over
it, from `status`, `error`, and `framePresented`.

```tsx
import { DeviceScreen, displayScreen, useDeviceScreenClient } from "@expo/hub-client";

function Screen() {
  const client = useDeviceScreenClient();
  const screen = displayScreen(client.screen);
  const aspectRatio = screen ? `${screen.width} / ${screen.height}` : "9 / 19.5";
  const loading = client.status !== "error" && client.status !== "idle" && !client.framePresented;

  return (
    <div style={{ position: "relative", width: 360, aspectRatio, background: "#eee" }}>
      <DeviceScreen client={client} />
      {loading && <Spinner />}
      {client.status === "error" && <p role="alert">{client.error}</p>}
    </div>
  );
}
```

### Show the screen in its device shape

Import `DeviceShape` from `@expo/hub-client/shapes` to clip the screen to the shape
of its device: the corners of each iPhone, iPad, and Pixel model, and the shape of the
display that an iPhone Duo shows. Like `DeviceScreen`, it takes the client, and it turns
with the device. It only clips, so it draws nothing and pointer input keeps working. A
model without a known shape gets no clip. Apps that do not import
`@expo/hub-client/shapes` do not bundle the shapes.

```tsx
import { DeviceScreen, useDeviceClient } from "@expo/hub-client";
import { DeviceShape, useScreenShape } from "@expo/hub-client/shapes";

function ShapedScreen({ model }: { model: string }) {
  const client = useDeviceClient();
  // The shape as the viewer sees it, turned with the device, for the box's proportions.
  const shape = useScreenShape({ client, model });
  const aspectRatio = shape ? `${shape.width} / ${shape.height}` : "9 / 19.5";
  return (
    <div style={{ position: "relative", width: 360, aspectRatio }}>
      <DeviceShape client={client} model={model} style={{ position: "absolute", inset: 0 }}>
        <DeviceScreen client={client} />
      </DeviceShape>
    </div>
  );
}
```

The client's device name is the default model, but a simulator can report its name
late. Pass `model` when you know it: the simulator device type name on iOS, such as
`"iPhone 17 Pro"`, or the AVD hardware profile id on Android, such as `"pixel_9"`.
`platform`, `display`, `orientation`, and `shape` also override the client, and
without a client they are the only source, for example for a recording:

```tsx
<DeviceShape
  platform="ios"
  model="iPhone Duo"
  display="inner"
  style={{ position: "absolute", inset: 0 }}
>
  <video src={recordingUrl} />
</DeviceShape>
```

`useScreenShape` returns the same shape for layout, such as the box's aspect ratio above.
The clip keeps the corners right for the shape's own proportions, so give the box those
proportions, or pass the box's `aspectRatio` to `DeviceShape`.
`screenShapeClipPath` returns the CSS `clip-path` for an element that you cannot wrap.

### Show the device as a 3D model

Import `DeviceModelScreen` from `@expo/hub-client/models` to show the device as its 3D
model, with the live screen on its display. It takes the place of `DeviceScreen`: touch,
scroll, and keyboard input work on the model, and a foldable folds with the device and
has handles on its edges that move the hinge. The iPhone Duo, the iPhone 18 Pro, the
Pixel 9 Pro, and the Pixel 9 Pro Fold have a model.

The entry needs three.js. Install the two optional peer dependencies:

```sh
npm install three three-mesh-bvh
```

The scene is tested with `three` 0.186 and `three-mesh-bvh` 0.9.18. three.js changes
its API between minor versions, so the peer range of `three` is `>=0.186.0`. npm stops
the install of hub-client (`ERESOLVE`) in an app that has an older `three`, also when
the app does not import this entry.

Apps that do not import `@expo/hub-client/models` do not bundle three.js or the models.
`@expo/hub-client/models/catalog` has the parts that do not need three.js, so an app can
check for a model first and load the 3D screen only when it shows one:

```tsx
import { DeviceScreen, useDeviceClientSelector } from "@expo/hub-client";
import {
  type DeviceModelAssets,
  deviceModelStreamable,
  modelStageMaxSide,
  resolveDeviceModel,
  useDeviceModelScreenClient,
} from "@expo/hub-client/models/catalog";
import iphoneDuoModel from "@expo/hub-client/models/iphone-duo.glb";
import pixel9ProFoldModel from "@expo/hub-client/models/pixel-9-pro-fold.glb";
import { lazy, Suspense, useState } from "react";

const DeviceModelScreen = lazy(() =>
  import("@expo/hub-client/models").then((entry) => ({ default: entry.DeviceModelScreen })),
);

// The models this app shows. Another model keeps the flat screen.
const MODEL_URLS: DeviceModelAssets = {
  "ios:iphone-duo": iphoneDuoModel,
  "android:pixel-9-pro-fold": pixel9ProFoldModel,
};

function ModelScreen({ model: modelName }: { model: string }) {
  // The part of the client that the 3D screen reads. It also fits `DeviceScreen`.
  const client = useDeviceModelScreenClient();
  const platform = useDeviceClientSelector((client) => client.platform);
  const [unavailable, setUnavailable] = useState(false);
  // The same names as for `DeviceShape`: "iPhone Duo", "pixel_9_pro_fold", …
  const model = resolveDeviceModel({ platform, model: modelName });
  const modelUrl = model ? MODEL_URLS[model.id] : undefined;
  if (!model || !modelUrl || unavailable || !deviceModelStreamable(model, client)) {
    return <DeviceScreen client={client} />;
  }
  const side = modelStageMaxSide(model, 360);
  return (
    <div style={{ position: "relative", width: side, height: side }}>
      <Suspense fallback={null}>
        <DeviceModelScreen
          client={client}
          model={model}
          modelUrl={modelUrl}
          onUnavailable={() => setUnavailable(true)}
        />
      </Suspense>
    </div>
  );
}
```

Show one `ModelScreen` per device, for example with the device ID as its key
(`<ModelScreen key={device.id} model={device.model} />`): the scene loads its model once,
and the key also clears the failure of the device before.

The package has one GLB file per model: `@expo/hub-client/models/iphone-duo.glb`,
`iphone-18-pro.glb`, `pixel-9-pro.glb`, and `pixel-9-pro-fold.glb`, 2 to 6 MB each.
Import the files of the models you show, so that your bundler emits them and gives you
their URLs, and pass the URL as `modelUrl`. Your bundler must treat `.glb` as an asset.
The package types each import as that URL, a string. With a bundler that has no rule for
`.glb` files, such as Turbopack, take the URL without an import:

```ts
const iphoneDuoModel = new URL("@expo/hub-client/models/iphone-duo.glb", import.meta.url).href;
```

The model loads only when `DeviceModelScreen` mounts. When the model or WebGL is not
available, `onUnavailable` runs: show the flat `DeviceScreen` then.

The iPhone Duo's model needs `client.fold` and `client.displays`, which
`deviceModelStreamable` checks. The other models show the flat stream on their display.

`useDeviceModelScreenClient` is to `DeviceModelScreen` what `useDeviceScreenClient` is to
`DeviceScreen`: it gives the screen inputs, the displays, and the orientation, and it does
not update for metrics, FPS, or logs. `DeviceModelScreen` takes this type,
`DeviceModelScreenClient`, so it cannot read another property of the client. A full
`DeviceClient` also fits.

Do not hide the element around `DeviceModelScreen` with `visibility: hidden`, for example
while your own loading UI shows. The browser then presents no video frames, so the model
never gets its first frame and stays hidden. Use `opacity: 0`.

A page with a Content Security Policy must allow two things for the models:

- `blob:` in `connect-src`. three.js fetches the textures inside a model file from blob
  URLs that it makes.
- `'wasm-unsafe-eval'` in `script-src`. The model files are compressed with Meshopt, and
  three.js decodes them with WebAssembly.

### Fold a foldable device

`client.fold` has the fold state of a foldable device, such as the iPhone Duo, and is
`null` for other devices. `client.capabilities.fold` lists the commands that the device
accepts: an angle range, the named poses with their hinge angles, and Table Mode. It is
`false` when the device offers no fold commands. Send only what it lists.

```tsx
import { useDeviceClient } from "@expo/hub-client";

function FoldButtons() {
  const { fold, capabilities } = useDeviceClient();
  const controls = capabilities.fold;
  if (!fold || !controls) return null;
  const range = controls.angle;

  return (
    <>
      <span>
        {fold.angle ?? "?"}° {fold.pose ?? "custom"} {fold.pending ? "(moving)" : ""}
      </span>
      {controls.poses.book && (
        <button onClick={() => fold.setControl({ control: "pose", value: "book" })}>Book</button>
      )}
      {range && (
        <button onClick={() => fold.setControl({ control: "angle", value: range.max })}>
          Most open
        </button>
      )}
      {controls.tableMode && fold.tableMode?.available && (
        <button onClick={() => fold.setControl({ control: "tableMode", value: true })}>
          Table Mode
        </button>
      )}
    </>
  );
}
```

While `fold.unavailable` is set, the device does not accept fold commands, so disable your
fold controls. An Android recording sets it to its recording lock reason, unless the recording
reports that it follows folds; serve-emu does that for a foldable with gRPC capture.

`fold.tableMode` and `fold.physical` are present only on a device that has them. The
poses share one vocabulary, `FOLD_POSES`: `closed`, `open`, `laptop`, `book`, and
`tent`. `fold.observe` reports the steps of each fold command, from its request to its
outcome, whichever control sent it. A queued command that a newer one replaces gets only
its request.

### Show each display of a foldable

On an iPhone Duo, `client.displays` lists the `cover` and the `inner` display. Attach
one element per display, of the kind `client.videoKind` names, to stream each display
yourself. While any display has an element, the client parks the flat stream, and
`status` follows the active display. Send input to a display with its `id`, in that
display's coordinates. The client drops a gesture that begins on a display that the
device does not present (`client.screen.display`).

```tsx
import { useDeviceClient } from "@expo/hub-client";

function Displays() {
  const client = useDeviceClient();
  // A tap in the middle of the inner display.
  const tapInner = () => {
    client.sendTouch({ phase: "begin", display: "inner", x: 0.5, y: 0.5 });
    client.sendTouch({ phase: "end", display: "inner", x: 0.5, y: 0.5 });
  };

  return (
    <>
      {client.displays?.map((display) =>
        client.videoKind === "video" ? (
          <video key={display.id} ref={display.attachVideo} autoPlay muted playsInline />
        ) : client.videoKind === "canvas" ? (
          <canvas key={display.id} ref={display.attachVideo} />
        ) : (
          <img key={display.id} ref={display.attachVideo} alt="" />
        ),
      )}
      <button onClick={tapInner}>Tap the inner display</button>
    </>
  );
}
```

`deviceModelUrl` is a 3D model of the device, Xcode's for the iPhone Duo. The Hub's 3D
preview uses it with `displays` and `fold.observe`.

### Show CPU usage

Use `useDeviceClientSelector` when you need one value from a larger object. This component
updates when the latest CPU percentage changes, even if memory or network readings change.

```tsx
import { useDeviceClientSelector } from "@expo/hub-client";

function Cpu() {
  const cpuPct = useDeviceClientSelector((client) => client.activity?.samples.at(-1)?.cpuPct);

  return <span>{cpuPct == null ? "Waiting for metrics" : `CPU ${cpuPct.toFixed(1)}%`}</span>;
}
```

Reading `activity` with `useDeviceClient` would update the component whenever any part
of `activity` changes.

### Keep updates focused

- Read state in your component body so it updates with the device. Data read only in an
  event handler can be out of date. Controls such as `client.rotate()` use the latest callback.
- Pick named properties when destructuring. Spreading the client or using `{ status, ...rest }`
  subscribes to every property. Reading `activity.samples` subscribes to the whole `activity` object.
- Keep selectors simple. Return a number, string, boolean, or an existing object. If you
  build a new object, pass a comparison function as the second argument.
- Treat the client and its data as read-only.

## Connect to a token-gated Hub

A Hub started with `npx expo-device-hub --require-token` needs its session token on every
request. The Hub dashboard itself needs nothing extra: opening the link with the token gives
the browser a cookie that covers every request. A page on another origin has no such cookie,
so pass the token to the provider:

```tsx
<DeviceClientProvider
  key={udid}
  platform="ios"
  options={{
    baseUrl: "http://127.0.0.1:3400/vendor/serve-sim",
    device: udid,
    streamMode: "mjpeg",
    token,
  }}
>
  <Screen />
</DeviceClientProvider>
```

For Android, use `platform="android"` and the `/vendor/serve-emu` URL.
The client sends the token as `Authorization: Bearer <token>`, as a `serve-sim.token.<token>` or
`serve-emu.token.<token>`
WebSocket subprotocol, and as `?token=` only where a browser cannot set a header (the MJPEG
`<img>`, `EventSource`).

The token does not replace CORS. Start the Hub with `--cors-origin` and the origin of your page,
once for each origin:

```sh
npx expo-device-hub --require-token --cors-origin https://example.com
```

The flag applies to iOS and Android. Without it, only a page on a loopback origin, such as
`http://localhost:5173`, can read the Hub's responses. For Android, the Hub must also listen on
a loopback address. On that page, Android refuses HTTP requests that change device state, such
as rotate, screenshot, and device settings. iOS refuses serve-sim's control socket, which carries
logs, events, metrics, device settings, location, and app actions.

## Call device controls

Every control lives on the `DeviceClient`. Controls are no-ops while nothing is connected,
and each backend ignores the buttons its platform does not have.

```ts
// Hardware buttons: 'home' | 'back' | 'recents' | 'power' | 'appSwitcher' | 'hideKeyboard'
client.pressButton("home");

client.rotate();
// client.capabilities.orientation is false, or { orientations: DeviceOrientation[] } with the
// poses that setOrientation accepts. client.orientation shows the choice at once, then the
// backend's report; read client.orientationPending and client.orientationError like location.
client.setOrientation("landscape_left");
// Observed iOS devices separate app screenOrientation from physical deviceOrientation.
// A null observation is unknown; omitted fields mean the helper lacks this contract.
// screen.orientation follows the app interface in this mode; displayScreen/streamGeometry
// use physical pose for framing and map video/input accordingly. Duo and older helpers
// retain their existing geometry. client.orientation follows physical pose on observed iOS,
// including Duo, so portrait-only apps do not reset the Rotate cursor;
// Native-pose Duo keeps its clockwise physical order; older Duo uses legacy names.
// Ordinary observed iOS uses CLOCKWISE_ORIENTATIONS; older helpers use DEVICE_ORIENTATIONS.
// framesUpright means the backend already sends upright frames (serve-emu).
// While an Android recording could break, client.recordingLock is "status-unknown" or
// "recording" and rotate, setOrientation and the stream setters are silently ignored. Disable
// those controls from it. A recording that the server reports as independent (its own encode in
// the emulator capture agent) never locks them. Fold has its own reason, client.fold.unavailable. client.orientationUnavailable gives the reason orientation cannot
// change now, also while the iOS input socket cannot take input.
client.reload(); // reload the running React Native bundle
client.setAppearance("dark"); // 'light' | 'dark'; read it back from client.appearance

// { blob, artifact, metadata? }, or null when capture fails. `artifact` is the session artifact
// outcome: { status: 'saved' } | { status: 'disabled' } | { status: 'failed', error?: string }
// | null (null for a backend that does not report one). `metadata` is the capture's
// { width, height, displayRotation, screen? }; it is absent on older servers, and a zero width
// or height or a null displayRotation means unknown.
const capture = await client.screenshot();
if (capture?.artifact?.status === "failed")
  console.warn("not saved to session artifacts", capture.artifact.error);

// Optional smaller JPEG (requires a backend that supports image options).
// Check blob.type: older servers may ignore the requested options.
const smaller = await client.screenshot({ maxWidth: 402, format: "jpeg", quality: 80 });

// Input is normalized to 0..1 of the screen, so it works for every device size.
client.sendTouch({ phase: "begin", x: 0.5, y: 0.5 });
client.sendTouch({ phase: "end", x: 0.5, y: 0.5 });
client.sendKey({ phase: "down", code: "KeyA", key: "a", repeat: false });
client.sendKey({ phase: "up", code: "KeyA", key: "a", repeat: false });

// Logs are off until you attach them.
client.attachLogs();
client.logs; // DeviceLog[]
client.detachLogs();
```

Optional features such as device settings, camera feeds, the accessibility tree, location,
and app permissions are only available on some backends. Check `client.capabilities` before
you show their controls. The full `DeviceClient` contract, with a comment on every field, is
in [`src/types.ts`](./src/types.ts).

### Install dropped apps

On an iOS Simulator, `client.appInstall` uploads and installs a Simulator `.tar.gz` archive
or a dropped `.app` folder. It is null until the device's config arrives, and stays null for
a serve-sim that does not advertise app installs.

```ts
// From a drop event: a File for an archive, or a FileSystemEntry for a folder.
await client.appInstall?.installFile(file, (progress) => {
  // 0..1 while uploading, null while the Simulator installs.
});
await client.appInstall?.installFolder(item.webkitGetAsEntry()!, onProgress);
```

The app opens after it installs. Pass `{ launch: false }` as the third argument to install
only. Both methods resolve `{ opened }`, which is true only when the server reports that the
app opened. A serve-sim without the launch option installs only, so `opened` is false.
When the app installs but does not open, the promise rejects with an error message that
starts with `APP_NOT_OPENED`. `describeUploadError(name, "app", error.message)` then gives
the title "Installed <name>" and puts the cause in details. Do not offer a retry for this
error: the app is already installed.

```ts
const { opened } = await client.appInstall!.installFile(file, onProgress, { launch: false });
```

The upload code and the Worker that packs a folder ship in this package; the server sends
no code. By default the Worker starts from a `blob:` URL, so a page with a Content Security
Policy needs `worker-src blob:`. A page that cannot allow it can start the packaged Worker
from its own origin with `options.createAppDropWorker`:

```ts
const createAppDropWorker = () =>
  new Worker(new URL("@expo/hub-client/app-drop-worker", import.meta.url), { type: "module" });
```

Each install uses its own connection to the server, so it keeps running when the provider
switches to another device.

`describeUploadError(name, "app", error.message)` turns a rejected install into a title, a
short body and optional full details. For format, folder and host errors, this is the same
text the serve-sim preview shows, except `UNSUPPORTED_DROP`: with kind `"app"`, its body names
only .app folders and .tar.gz archives, but the preview also names images and videos. When the HubClient connection to the server closes
(`exec-ws` errors), the host can still finish the install, so the text says to check the
device before a retry. The serve-sim preview does not show this text. Pass `false` as a fourth argument when the error came before
`progress(null)`, that is, before the install request was sent. The format
checks (`isAppArchiveName`, `isUnsupportedAppArchive`) and their messages
(`UNSUPPORTED_INSTALL_FORMAT`, `APP_FOLDER_GUIDANCE`, `APP_FOLDER_UNREADABLE`,
`UNSUPPORTED_DROP`, `APP_NOT_OPENED`) are exported too, so a drop target can refuse a file before it uploads.

## Remote connections

Set `options.baseUrl` on `DeviceClientProvider` to the remote streaming server:

- iOS: `https://hub.example.test/device-hub/vendor/serve-sim`
- Android: `https://hub.example.test/device-hub/vendor/serve-emu`

### iOS embedding

When embedding the iOS screen on another site, pass the public serve-sim mount that serves
`/api` and `/helper` as `baseUrl`, for example `https://sim.example.test/preview/session`.
The stream and input URLs then use that server. Start serve-sim with
`--cors-origin <origin>` for the origin of the embedding page, for example
`--cors-origin http://localhost:8081`. Without it, the exec-ws socket closes, and logs,
events, metrics and UI requests stop, even when both servers run on `localhost`.

The foreground app icon does not need exec-ws. hub-client reads it from serve-sim's
`/api/apps/icon` route, a plain GET, when `/api` advertises the route. Older servers send the
icon over exec-ws.

A serve-sim started with `--require-token`, such as an EAS Simulator Preview session, needs
its session token on every request. Pass it as `options.token`:

```tsx
<DeviceClientProvider
  key={udid}
  platform="ios"
  options={{
    baseUrl: "https://sim.example.test/preview/session",
    device: udid,
    streamMode: "mjpeg",
    token,
  }}
>
  <Screen />
</DeviceClientProvider>
```

The token does not replace `--cors-origin`.

## License

MIT
