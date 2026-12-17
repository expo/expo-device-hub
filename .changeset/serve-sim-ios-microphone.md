---
"@expo/serve-sim": minor
"expo-device-hub": minor
---

Add a simulated microphone for the iOS Simulator. A serve-sim session arms it for user apps at session start. An app can then record on a Mac that has no audio input, and it records silence until a source is set. `serve-sim mic enable --file <path> [--loop]` plays an audio file when an app records, and `serve-sim mic play` starts or replays the file immediately. `serve-sim mic switch <silence|file|stream>` changes the source without an app restart. `serve-sim mic status` reports the feed, and `serve-sim mic disable` stops it. The Tools panel of the preview has a Microphone tool that sends an audio file or the viewer's browser microphone to the Simulator. The browser microphone opens only after the viewer selects it in the panel. The microphone of the host is never a source. A page that shows the preview in an iframe must add `microphone` to the iframe's `allow` list for the browser microphone.

The serve-sim that `expo-device-hub` bundles now includes the simulated microphone and its native files.
