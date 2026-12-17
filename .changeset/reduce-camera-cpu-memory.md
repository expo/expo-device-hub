---
"@expo/serve-sim": patch
"expo-device-hub": patch
---

Reduce iOS simulator camera helper and injector CPU and memory usage by lazily faulting IOSurface ring slots, rendering the placeholder directly into ring surfaces with dirty-rect updates, decoding pushed browser frames directly via CoreImage without CoreGraphics's RIP cache, and using an 8-bit BGRA working format in the injector.
