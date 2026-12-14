---
"@expo/serve-sim": patch
---

The serve-sim preview's WebRTC offer now has a second m-line, `m=audio` with `a=recvonly`, after the video m-line. A server that does not send audio can answer it with `a=inactive`, and video works as before. The preview treats audio as available only when the answer sends audio with an `a=ssrc:` line, the audio track arrives, and its first RTP packet arrives. The stats panel's codec name now ignores audio codecs.
