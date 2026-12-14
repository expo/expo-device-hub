// Wire format for serve-sim's simulator microphone feed (version 2).
//
// SimMicHelper (on macOS) owns one POSIX shared-memory region per feed. It
// creates the region, writes 48 kHz stereo S16 audio into a ring of
// SIMMIC_CAPACITY_FRAMES frames, and unlinks the region when it stops.
// SimMicInjector (inside each Simulator app that records) only opens the
// existing region; it never creates it.
//
// One writer, many readers. The writer stores the samples, then publishes
// them with a release store of `writeFrame` (a monotonic frame count). Each
// reader keeps its own read position in process memory, so two apps that
// record at the same time both get every frame. Nothing a reader does can
// make the writer wait.
//
// Readers emit exact silence when `active` is 0, when the header is not
// valid, or when `lastWriteNs` is older than SIMMIC_STALE_NS (for example,
// after the helper was killed). They drop old samples when `streamGen` or
// `ownerPid` changes.
//
// A reader treats a header that is no longer valid as a lost ring: it emits
// silence and looks for a new region with the same name within 250 ms. A
// writer that stops must store 0 in `magic` before it unlinks the region, so
// that attached readers do not wait for the slower idle identity check.
//
// A reader that copies samples checks them afterwards, like a seqlock read:
// an acquire-release fence, then `writeFrame` and `streamGen` again. If the writer
// passed the copied frames (writeFrame - SIMMIC_CAPACITY_FRAMES > first
// frame read) or the stream changed, the copy may be torn and the reader
// discards it.
//
// Cache line 2 is the only part that readers write: hook-health telemetry,
// updated with atomic OR and add operations only.

#ifndef SERVE_SIM_MIC_RING_H
#define SERVE_SIM_MIC_RING_H

#include <stdalign.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>

#define SIMMIC_RING_MAGIC        0x4D535345u  // "ESSM"
#define SIMMIC_RING_VERSION      2u
#define SIMMIC_SAMPLE_RATE       48000u
#define SIMMIC_CHANNELS          2u
#define SIMMIC_CAPACITY_FRAMES   48000u       // 1.0 s at 48 kHz
#define SIMMIC_SAMPLES_OFFSET    256u
#define SIMMIC_SHM_SIZE          (SIMMIC_SAMPLES_OFFSET + (size_t)SIMMIC_CAPACITY_FRAMES * SIMMIC_CHANNELS * sizeof(int16_t))
#define SIMMIC_SHM_MODE          0600

// Source kind codes written by SimMicHelper.
#define SIMMIC_SOURCE_SILENCE    0u
#define SIMMIC_SOURCE_FILE       1u
#define SIMMIC_SOURCE_STREAM     2u

// Hook-health bitmask written atomically by SimMicInjector (atomic_fetch_or).
#define SIMMIC_HEALTH_INITIALIZED       (1u << 0)
#define SIMMIC_HEALTH_HOOKS_BOUND       (1u << 1)
#define SIMMIC_HEALTH_FAKE_PROP_READ    (1u << 2)
#define SIMMIC_HEALTH_IOPROC_WRAPPED    (1u << 3)
#define SIMMIC_HEALTH_INPUT_STARTED     (1u << 4)
#define SIMMIC_HEALTH_MISSING_SYMBOL    (1u << 5)
#define SIMMIC_HEALTH_STRATEGY_FAKE     (1u << 6)
#define SIMMIC_HEALTH_STRATEGY_REPLACE  (1u << 7)

// Staleness threshold: if helper stops updating lastWriteNs (e.g. SIGKILL), readers emit silence.
#define SIMMIC_STALE_NS          500000000ULL  // 500 ms

// Sentinel for SimMicRingHeader.startFrame when no clip-start boundary is published.
#define SIMMIC_NO_START_FRAME    UINT64_MAX

// File playback. The writer paces a file at 48 kHz by wall clock, except for
// the frames below, which it publishes with no wait. A reader snaps to
// `startFrame` only while `writeFrame - startFrame` is inside its catch-up
// window, and it derives that window from these values (simmic-source.c). So
// the writer must use these names, and must not publish more unpaced frames
// after `startFrame` than they allow.
#define SIMMIC_CHUNK_FRAMES      480u   // largest single write: 10 ms
#define SIMMIC_PLAY_BURST_FRAMES 2880u  // 60 ms at a clip start or resume
#define SIMMIC_EOF_PAD_FRAMES    6144u  // 128 ms of zeros after the last frame of a non-looping clip

typedef struct {
  // Cache line 0 (bytes 0..63): immutable metadata + helper lifecycle
  _Atomic uint32_t magic;
  uint32_t version;
  uint32_t sampleRate;
  uint32_t channels;
  uint32_t capacityFrames;
  uint32_t ownerPid;
  _Atomic uint32_t active;      // 1 = helper actively writing non-silence audio; 0 = silence/stopped/armed
  _Atomic uint32_t sourceKind;  // SIMMIC_SOURCE_*
  _Atomic uint32_t streamGen;   // bumped on source switch / stream start / play / resume
  uint32_t reserved0Pad;        // aligns startFrame to 8 bytes
  _Atomic uint64_t startFrame;  // writeFrame where current file clip/resume began, or SIMMIC_NO_START_FRAME
  uint32_t reserved0[4];

  // Cache line 1 (bytes 64..127): writer hot cache line
  alignas(64) _Atomic uint64_t writeFrame;   // monotonic total frames written (release store)
  _Atomic uint64_t lastWriteNs;              // mach_absolute_time() converted to ns
  uint8_t reserved1[48];

  // Cache line 2 (bytes 128..191): reader-written hook-health telemetry & recording heartbeat
  alignas(64) _Atomic uint32_t hookFlags;
  _Atomic uint32_t hookAppCount;
  _Atomic uint32_t fakePropReadCount;
  _Atomic uint32_t ioProcWrapCount;
  _Atomic uint32_t lastHookPid;
  uint32_t reserved2Pad;                     // aligns lastReadNs to 8 bytes
  _Atomic uint64_t lastReadNs;               // mach_absolute_time() ns; updated on active input IOProc pulls
  uint8_t reserved2[32];
} SimMicRingHeader;

_Static_assert(offsetof(SimMicRingHeader, startFrame) == 40, "startFrame must be at offset 40");
_Static_assert(offsetof(SimMicRingHeader, writeFrame) == 64, "writeFrame must be at offset 64");
_Static_assert(offsetof(SimMicRingHeader, hookFlags) == 128, "hookFlags must be at offset 128");
_Static_assert(offsetof(SimMicRingHeader, lastReadNs) == 152, "lastReadNs must be at offset 152");
_Static_assert(sizeof(SimMicRingHeader) <= SIMMIC_SAMPLES_OFFSET, "SimMicRingHeader overflows samples offset");
// Readers in other processes use the 64-bit atomics in shared memory, so
// they must not fall back to a process-local lock.
_Static_assert(ATOMIC_LLONG_LOCK_FREE == 2, "64-bit atomics must be lock-free");

static inline int16_t *SimMicRingSamples(SimMicRingHeader *h) {
  return (int16_t *)((char *)h + SIMMIC_SAMPLES_OFFSET);
}

static inline int SimMicRingHeaderValid(const SimMicRingHeader *h) {
  return h != NULL &&
         atomic_load_explicit(&h->magic, memory_order_acquire) == SIMMIC_RING_MAGIC &&
         h->version == SIMMIC_RING_VERSION &&
         h->sampleRate == SIMMIC_SAMPLE_RATE &&
         h->channels == SIMMIC_CHANNELS &&
         h->capacityFrames == SIMMIC_CAPACITY_FRAMES;
}

#endif
