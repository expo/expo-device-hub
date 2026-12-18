---
"@expo/serve-sim": minor
"expo-device-hub": minor
---

Polish the `@expo/serve-sim` host-action catalog for iOS camera and microphone controls:

- Add public `camera.enable` (with optional `mirror`, defaulting to `auto`), `camera.disable`, and `camera.status` host actions alongside `mic.enable`, `mic.disable`, and `mic.status`, while keeping `camera.inject` and hidden `camera.stopWebcam` for backwards compatibility.
- Sanitize `camera.status` and `GET /helper/<udid>/camera/status` for remote viewers (omitting host PIDs, `streamSelection`, and `initialError`, redacting non-upload paths, and supporting lowercase UDIDs).
- Clarify hosted-VM and persistent `/exec-ws` caveats for `source: "stream"` and `source: "webcam"` in action catalog descriptions and webcam unavailability errors.
