---
"@expo/serve-sim": minor
"expo-device-hub": minor
---

Polish the `@expo/serve-sim` host-action catalog for iOS camera and microphone controls:

- Add public `camera.enable` (with optional `mirror`, defaulting to `auto`), `camera.disable`, and `camera.status` host actions alongside `mic.enable`, `mic.disable`, and `mic.status`, while keeping `camera.inject` and hidden `camera.stopWebcam` for backwards compatibility.
- Sanitize `camera.*` host action replies and `GET /helper/<udid>/camera/status` for remote viewers (omitting host PIDs, `shm`, and `streamSelection` while keeping stream selection out of band for the frame relay, redacting non-upload paths and host PIDs in errors, and supporting lowercase UDIDs and device-name resolution on status actions).
- Clarify hosted-VM and persistent `/exec-ws` caveats for `source: "stream"` and `source: "webcam"` in action catalog descriptions and webcam unavailability errors.
