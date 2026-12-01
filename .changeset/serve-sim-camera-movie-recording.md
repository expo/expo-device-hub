---
"@expo/serve-sim": patch
---

Apps can record video from the simulated camera. `AVCaptureMovieFileOutput` recordings on the fake camera, such as expo-camera's `recordAsync`, now write the camera's frames to the movie file instead of failing with `AVErrorUnknown` (-11800). Movies have no audio track. Adding a movie output to a fake camera session no longer crashes the app when a preview layer joins the session.
