// SPDX-License-Identifier: MIT
// GPC1 capture socket protocol shared by the agent and its unit tests.
#pragma once
#include <cstdio>
#include <string>
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <utility>

namespace expo_capture {

// A recording-capable socket name no longer than the primary Unix address.
inline std::string recordingSocketPath(const std::string& path) {
  size_t start = path.rfind('/') + 1;
  std::string base = path.substr(start);
  if (base.empty()) return path;
  uint32_t hash = 2166136261u;
  for (unsigned char byte : path) { hash ^= byte; hash *= 16777619u; }
  char name[11]; snprintf(name, sizeof(name), "r-%08x", hash);
  std::string alias = std::string(name).substr(0, base.size());
  if (alias == base) alias[0] = 'R';
  return path.substr(0, start) + alias;
}


// Every record is a 32-byte big-endian header followed by `length` payload bytes:
// magic "GPC1", length u32, pts u64 (microseconds), flags u32, width u32,
// height u32, fps u32.
// @ref LLP 0031#socket-protocol — record and command meanings
constexpr size_t kHeaderBytes = 32;
constexpr uint32_t kMaxPayloadBytes = 8 * 1024 * 1024;
constexpr int kMaxEdge = 4096;
// The smallest longest-edge cap that 'S' accepts; 0 still means the native size.
constexpr int kMinMaxSize = 16;
constexpr int kMaxFps = 120;

enum RecordFlags : uint32_t {
  kFrame = 0,       // H.264 access unit, Annex-B.
  kKeyFrame = 1,    // IDR access unit that starts with SPS and PPS.
  kHello = 2,       // Native display size; payload is a JSON object.
  kConfigured = 3,  // Settings acknowledgement, or JSON encoderError; dimensions are the attempted size.
  kResized = 4,     // Native display size changed; a kConfigured record follows.
  kReplaced = 5,    // Capture unavailable: every consumer slot is in use (protocol 4), or the
                    // role is owned (protocol 3); legacy agents used it for replacement.
};

// Commands from the consumer: 'K' requests a keyframe. 'S' is followed by three
// big-endian u32 values: longest stream edge (0 = native), FPS, and bit rate.
// 'R' is followed by one big-endian u32: Android's display rotation, 0 to 3
// (Surface.ROTATION_0 to ROTATION_270). Hello's "protocol" is 2 or more when the
// agent accepts 'R'.
// Protocol 3 adds consumer roles. 'U' is followed by one big-endian u32: the role, 0 for the
// stream and 1 for the recording. 'C' is followed by two big-endian u32 values: the recording's
// canvas width and height, even, from 2 to 4096. Both come before the consumer's first 'S',
// which assigns the role; a consumer without 'U' is a stream consumer.
// Protocol 4 serves several consumers of each role, each with its own encoder, up to
// kMaxConsumers in all. Hello reports "maxConsumers".
constexpr uint8_t kCommandKeyFrame = 'K';
constexpr uint8_t kCommandSettings = 'S';
constexpr uint8_t kCommandRotation = 'R';
constexpr uint8_t kCommandRole = 'U';
constexpr uint8_t kCommandCanvas = 'C';
constexpr size_t kSettingsCommandBytes = 13;
constexpr size_t kRotationCommandBytes = 5;
constexpr size_t kRoleCommandBytes = 5;
constexpr size_t kCanvasCommandBytes = 9;
constexpr int kProtocolVersion = 4;

// @ref LLP 0028#agent-slots — consumer slots, one frame copy for every slot
// Each consumer is a live stream or a recording, with its own encoder and settings.
enum Role : int { kRoleStream = 0, kRoleRecording = 1 };
constexpr int kRoleCount = 2;
// Consumers that encode at the same time, of any role: two Hubs that each stream and record.
constexpr int kMaxConsumers = 4;
inline const char* roleName(int role) { return role == kRoleRecording ? "recording" : "stream"; }
constexpr uint32_t kMinBitRate = 100'000;
constexpr uint32_t kMaxBitRate = 50'000'000;

inline void writeU32(uint8_t* out, uint32_t value) {
  for (int i = 3; i >= 0; i--) {
    out[i] = value & 255;
    value >>= 8;
  }
}

inline uint32_t readU32(const uint8_t* in) {
  return (uint32_t(in[0]) << 24) | (uint32_t(in[1]) << 16) | (uint32_t(in[2]) << 8) | in[3];
}

inline void encodeHeader(uint8_t* out, uint32_t length, uint64_t ptsUs, uint32_t flags,
                         uint32_t width, uint32_t height, uint32_t fps) {
  out[0] = 'G';
  out[1] = 'P';
  out[2] = 'C';
  out[3] = '1';
  writeU32(out + 4, length);
  writeU32(out + 8, uint32_t(ptsUs >> 32));
  writeU32(out + 12, uint32_t(ptsUs));
  writeU32(out + 16, flags);
  writeU32(out + 20, width);
  writeU32(out + 24, height);
  writeU32(out + 28, fps);
}

struct StreamSettings {
  int maxSize = 0;
  int fps = 60;
  int bitRate = 12'000'000;
};

// Returns false when the command is outside the protocol bounds.
inline bool parseSettings(const uint8_t* command, StreamSettings& out) {
  if (command[0] != kCommandSettings) return false;
  uint32_t maxSize = readU32(command + 1), fps = readU32(command + 5),
           bitRate = readU32(command + 9);
  if (maxSize > uint32_t(kMaxEdge) || (maxSize != 0 && maxSize < uint32_t(kMinMaxSize)) ||
      fps < 1 || fps > uint32_t(kMaxFps) || bitRate < kMinBitRate || bitRate > kMaxBitRate)
    return false;
  out.maxSize = int(maxSize);
  out.fps = int(fps);
  out.bitRate = int(bitRate);
  return true;
}

// Returns false unless the command is 'R' with a rotation from 0 to 3.
inline bool parseRotation(const uint8_t* command, int& out) {
  if (command[0] != kCommandRotation) return false;
  uint32_t rotation = readU32(command + 1);
  if (rotation > 3) return false;
  out = int(rotation);
  return true;
}

// Returns false unless the command is 'U' with a known role.
inline bool parseRole(const uint8_t* command, int& out) {
  if (command[0] != kCommandRole) return false;
  uint32_t role = readU32(command + 1);
  if (role >= uint32_t(kRoleCount)) return false;
  out = int(role);
  return true;
}

// Returns false unless the command is 'C' with an even canvas from 2 to kMaxEdge on each edge.
inline bool parseCanvas(const uint8_t* command, int& width, int& height) {
  if (command[0] != kCommandCanvas) return false;
  uint32_t w = readU32(command + 1), h = readU32(command + 5);
  if (w < 2 || h < 2 || w > uint32_t(kMaxEdge) || h > uint32_t(kMaxEdge) || w % 2 || h % 2)
    return false;
  width = int(w);
  height = int(h);
  return true;
}

// A rectangle in output pixels, from the top-left corner.
struct Rect {
  int x = 0, y = 0, width = 0, height = 0;
  bool operator==(const Rect& other) const {
    return x == other.x && y == other.y && width == other.width && height == other.height;
  }
  bool operator!=(const Rect& other) const { return !(*this == other); }
};

// @ref LLP 0018#fold-canvas — the same placement as serve-emu's placeOnCanvas
// Where a frame goes on the recording canvas: centered, at its own size when it fits, else
// scaled down to fit. Every value is even, so chroma stays aligned.
inline Rect placeOnCanvas(int width, int height, int canvasWidth, int canvasHeight) {
  if (width < 2 || height < 2 || canvasWidth < 2 || canvasHeight < 2)
    throw std::runtime_error("invalid canvas placement");
  auto even = [](int value) { return value - value % 2; };
  int w = even(width), h = even(height);
  double scale = std::min({1.0, double(canvasWidth) / w, double(canvasHeight) / h});
  Rect rect;
  rect.width = std::max(2, even(int(double(w) * scale)));
  rect.height = std::max(2, even(int(double(h) * scale)));
  rect.x = even((canvasWidth - rect.width) / 2);
  rect.y = even((canvasHeight - rect.height) / 2);
  return rect;
}

// @ref LLP 0031#rotation — the panel-sized color buffer holds the turned picture
// The upright size of a native color buffer at an Android display rotation: the
// color buffer keeps the panel's orientation, so rotations 1 and 3 swap the edges.
inline std::pair<int, int> uprightSize(int width, int height, int rotation) {
  return rotation % 2 ? std::make_pair(height, width) : std::make_pair(width, height);
}

// Even-sized, aspect-preserving cap on the longest edge, as in the Linux experiment. A very
// narrow display keeps a short edge of 2, the smallest even size.
inline std::pair<int, int> streamSize(int width, int height, int maxSize) {
  if (maxSize < 0 || maxSize > kMaxEdge || width < 2 || height < 2)
    throw std::runtime_error("invalid stream size");
  int edge = std::max(width, height);
  int target = maxSize > 0 ? std::min(maxSize, edge) : edge;
  target = std::min(target, kMaxEdge);
  int w = std::max(2, int(int64_t(width) * target / edge) / 2 * 2);
  int h = std::max(2, int(int64_t(height) * target / edge) / 2 * 2);
  return {w, h};
}

// Clock-paced sampling before GPU work; tolerates callback jitter without drift.
// It never sleeps and never bursts to catch up after a stall.
struct FramePacer {
  int previousFps = 0;
  double nextUs = 0;
  bool take(int64_t elapsedUs, int fps) {
    double period = 1000000.0 / fps;
    if (previousFps != fps) {
      previousFps = fps;
      nextUs = double(elapsedUs);
    }
    if (double(elapsedUs) + std::min(1000.0, period * 0.05) < nextUs) return false;
    nextUs += period;
    if (nextUs <= double(elapsedUs)) nextUs = double(elapsedUs) + period;
    return true;
  }
};

}  // namespace expo_capture
