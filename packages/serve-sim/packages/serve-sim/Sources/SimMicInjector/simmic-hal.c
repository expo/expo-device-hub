// HAL client hooks.
//
// In the Simulator, every recording API (AVAudioRecorder, AVAudioEngine,
// AudioQueue, RemoteIO, VoiceProcessingIO) is served by an in-process media
// server. It does its device I/O through one HAL client IOProc on an
// aggregate device that AudioToolbox builds from the Simulator's selected
// input and output devices [observed with lldb, iOS 27.2: AQMEIO_HAL::_IOProc
// <- HALC_ProxyIOContext::IOWorkLoop]. When the selected input device has no
// input stream, that aggregate has none either, and every API fails.
//
// Two strategies, chosen from the Simulator's selected input device:
//   replace  The selected input device has real input. Nothing is faked; the
//            IOProc wrapper overwrites the real input data.
//   fake     The selected input device has no input (EAS has no input device
//            at all). The selected device gets one fake mono Float32 input
//            stream, and every aggregate that contains it gets one fake
//            stream per faked sub-device. The IOProc wrapper gives the app an
//            input buffer list for those streams.
// In both strategies the wrapper overwrites any real input data, so the host
// microphone never reaches the app.
//
// The aggregate builder (AggregateDevice::buildOrRebuild) rebuilds in a loop
// when the aggregate's input does not match the sum of its sub-devices'
// input [inferred from four observed cases: a fake on the aggregate only, a
// fake next to a real mic, and two faked output-only devices all loop; one
// faked device does not]. The spike faked every output-only device and gave
// each aggregate one stream, so with input = speakers and output =
// headphones the aggregate showed 1 input stream over sub-devices that showed
// 2, and it rebuilt forever [observed: 9 new aggregate IDs, then the
// recording failed, iOS 27.2]. Faking only the selected device, and counting
// the aggregate's fake streams from its active sub-devices, keeps the two
// equal [observed: one aggregate, the recording works, iOS 27.2].

#include "simmic.h"

#include <CoreAudio/CoreAudioTypes.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <mach/mach_time.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

// The iOS SDK has no AudioHardware.h, but the Simulator's CoreAudio exports
// the macOS HAL client API. These match the macOS declarations.
typedef UInt32 AudioObjectID;
typedef struct {
  UInt32 mSelector;
  UInt32 mScope;
  UInt32 mElement;
} AudioObjectPropertyAddress;
typedef OSStatus (*AudioDeviceIOProc)(AudioObjectID, const AudioTimeStamp *,
                                      const AudioBufferList *, const AudioTimeStamp *,
                                      AudioBufferList *, const AudioTimeStamp *, void *);
typedef AudioDeviceIOProc AudioDeviceIOProcID;
typedef void (^AudioDeviceIOBlock)(const AudioTimeStamp *, const AudioBufferList *,
                                   const AudioTimeStamp *, AudioBufferList *,
                                   const AudioTimeStamp *);
typedef OSStatus (*AudioObjectPropertyListenerProc)(AudioObjectID, UInt32,
                                                    const AudioObjectPropertyAddress *, void *);

#define FOURCC(a, b, c, d) (((UInt32)(a) << 24) | ((UInt32)(b) << 16) | ((UInt32)(c) << 8) | (UInt32)(d))
#define SEL_STREAM_CONFIG FOURCC('s', 'l', 'a', 'y')
#define SEL_STREAMS FOURCC('s', 't', 'm', '#')
#define SEL_STEREO FOURCC('d', 'c', 'h', '2')
#define SEL_LAYOUT FOURCC('s', 'r', 'n', 'd')
#define SEL_LATENCY FOURCC('l', 't', 'n', 'c')
#define SEL_SAFETY FOURCC('s', 'a', 'f', 't')
#define SEL_STREAM_USAGE FOURCC('s', 'u', 's', 'e')
#define SEL_NOMINAL_RATE FOURCC('n', 's', 'r', 't')
#define SEL_BUFFER_FRAMES FOURCC('f', 's', 'i', 'z')
#define SEL_VIRTUAL_FORMAT FOURCC('s', 'f', 'm', 't')
#define SEL_PHYSICAL_FORMAT FOURCC('p', 'f', 't', ' ')
#define SEL_DIRECTION FOURCC('s', 'd', 'i', 'r')
#define SEL_START_CHANNEL FOURCC('s', 'c', 'h', 'n')
#define SEL_TERMINAL FOURCC('t', 'e', 'r', 'm')
#define SEL_IS_ACTIVE FOURCC('s', 'a', 'c', 't')
#define SEL_CLASS FOURCC('c', 'l', 'a', 's')
#define SEL_BASE_CLASS FOURCC('b', 'c', 'l', 's')
#define SEL_OWNER FOURCC('s', 't', 'd', 'v')
#define SEL_DEVICES FOURCC('d', 'e', 'v', '#')
#define SEL_DEFAULT_INPUT FOURCC('d', 'I', 'n', ' ')
#define SEL_TRANSLATE_UID FOURCC('u', 'i', 'd', 'd')
#define SEL_DEVICE_UID FOURCC('u', 'i', 'd', ' ')
#define SEL_ACTIVE_SUBDEVICES FOURCC('a', 'g', 'r', 'p')
#define SCOPE_GLOBAL FOURCC('g', 'l', 'o', 'b')
#define SCOPE_INPUT FOURCC('i', 'n', 'p', 't')
#define SCOPE_OUTPUT FOURCC('o', 'u', 't', 'p')
#define CLASS_STREAM FOURCC('a', 's', 't', 'r')
#define CLASS_OBJECT FOURCC('a', 'o', 'b', 'j')
#define CLASS_AGGREGATE FOURCC('a', 'a', 'g', 'g')
#define ERR_UNKNOWN_PROPERTY FOURCC('w', 'h', 'o', '?')
#define ERR_BAD_SIZE FOURCC('!', 's', 'i', 'z')
#define ERR_UNSPECIFIED FOURCC('w', 'h', 'a', 't')
#define SYSTEM_OBJECT 1u
#define NO_BUFFERS UINT32_MAX  // config_buffers() could not read the property

typedef OSStatus (*GetData_t)(AudioObjectID, const AudioObjectPropertyAddress *, UInt32,
                              const void *, UInt32 *, void *);
typedef OSStatus (*GetSize_t)(AudioObjectID, const AudioObjectPropertyAddress *, UInt32,
                              const void *, UInt32 *);
typedef Boolean (*Has_t)(AudioObjectID, const AudioObjectPropertyAddress *);
typedef OSStatus (*Settable_t)(AudioObjectID, const AudioObjectPropertyAddress *, Boolean *);
typedef OSStatus (*SetData_t)(AudioObjectID, const AudioObjectPropertyAddress *, UInt32,
                              const void *, UInt32, const void *);
typedef OSStatus (*CreateIOProc_t)(AudioObjectID, AudioDeviceIOProc, void *, AudioDeviceIOProcID *);
typedef OSStatus (*CreateIOProcBlock_t)(AudioDeviceIOProcID *, AudioObjectID, dispatch_queue_t,
                                        AudioDeviceIOBlock);
typedef OSStatus (*DevStart_t)(AudioObjectID, AudioDeviceIOProcID);
typedef OSStatus (*Listener_t)(AudioObjectID, const AudioObjectPropertyAddress *,
                               AudioObjectPropertyListenerProc, void *);

static GetData_t real_GetData;
static GetSize_t real_GetSize;
static Has_t real_Has;
static Settable_t real_Settable;
static SetData_t real_SetData;
static Listener_t real_AddListener;
static Listener_t real_RemoveListener;
static CreateIOProc_t real_CreateIOProc;
static CreateIOProcBlock_t real_CreateIOProcBlock;
static DevStart_t real_DevStart;
static DevStart_t real_DevStop;

// 0 until simmic_hal_start(): every hook then calls the real function and
// logs nothing. Set once, never cleared.
static _Atomic int g_fake;
static int g_trace;

static inline int faking(void) { return atomic_load_explicit(&g_fake, memory_order_acquire); }

static void note_stream_usage(AudioObjectID dev, const void *data, UInt32 size);

#pragma mark - Selected input device and strategy

enum { STRATEGY_FAKE = 1, STRATEGY_REPLACE = 2 };

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;  // everything below until the hooks
static int g_forced;          // SIMMIC_INPUT=fake|replace, 0 for auto
static int g_strategy;        // current strategy
static AudioObjectID g_selected;  // Simulator's selected input device, 0 = none
// The one device that gets a fake input, or 0 for every output-only device
// (no input device selected, or the forced fake strategy with a selected
// device that has real input).
static AudioObjectID g_fake_target;
static unsigned g_gen;        // bumped when the selection changes: devices are probed again
static char g_plist[1024];    // the Simulator's audiosettings.plist
static struct stat g_plist_stat;
static int g_plist_seen;      // 0 = never read, 1 = read, 2 = missing
static uint64_t g_next_check; // mach time of the next plist stat
static uint64_t g_check_ticks;

static UInt32 config_buffers(AudioObjectID dev, UInt32 scope) {
  AudioObjectPropertyAddress a = {SEL_STREAM_CONFIG, scope, 0};
  UInt32 size = 0;
  if (real_GetSize(dev, &a, 0, NULL, &size) != 0 || size < sizeof(UInt32)) return NO_BUFFERS;
  AudioBufferList *abl = calloc(1, size);
  if (abl == NULL) return NO_BUFFERS;
  OSStatus e = real_GetData(dev, &a, 0, NULL, &size, abl);
  UInt32 n = e == 0 ? abl->mNumberBuffers : NO_BUFFERS;
  free(abl);
  return n;
}

static UInt32 get_u32(AudioObjectID obj, UInt32 sel, UInt32 fallback) {
  AudioObjectPropertyAddress a = {sel, SCOPE_GLOBAL, 0};
  UInt32 v = 0, size = sizeof(v);
  if (real_GetData(obj, &a, 0, NULL, &size, &v) != 0 || size != sizeof(v)) return fallback;
  return v;
}

// Reads sim_input_device_uid from the Simulator's audiosettings.plist. The
// Simulator writes it as XML [observed, iOS 27.2], so a string search is
// enough and no CoreFoundation is needed. Returns 0 when the key is missing.
static int read_input_uid(char *uid, size_t cap) {
  static const char key[] = "<key>sim_input_device_uid</key>";
  char buf[16384];
  int fd = open(g_plist, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0) return 0;
  buf[n] = 0;
  char *p = strstr(buf, key);
  if (p == NULL) return 0;
  p += sizeof(key) - 1;
  while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
  if (strncmp(p, "<string>", 8) != 0) return 0;
  p += 8;
  char *end = strstr(p, "</string>");
  if (end == NULL) return 0;
  size_t o = 0;
  static const struct { const char *from; char to; } ent[] = {
      {"&amp;", '&'}, {"&lt;", '<'}, {"&gt;", '>'}, {"&quot;", '"'}, {"&apos;", '\''}};
  while (p < end && o + 1 < cap) {
    char c = *p++;
    if (c == '&') {
      for (size_t i = 0; i < sizeof(ent) / sizeof(ent[0]); i++) {
        size_t len = strlen(ent[i].from);
        if (strncmp(p - 1, ent[i].from, len) == 0) {
          c = ent[i].to;
          p += len - 1;
          break;
        }
      }
    }
    uid[o++] = c;
  }
  uid[o] = 0;
  return o > 0;
}

// CoreFoundation is resolved at run time (LLP 0007: link libSystem only). It
// is loaded in every process that uses the HAL, because CoreAudio links it.
typedef const void *CFRef;
#define CF_UTF8 0x08000100u
static CFRef (*cf_create)(CFRef alloc, const char *s, UInt32 enc);
static Boolean (*cf_cstring)(CFRef s, char *buf, long size, UInt32 enc);
static void (*cf_release)(CFRef);

static int load_cf(void) {
  if (cf_create && cf_cstring && cf_release) return 1;
  cf_create = (CFRef(*)(CFRef, const char *, UInt32))dlsym(RTLD_DEFAULT, "CFStringCreateWithCString");
  cf_cstring = (Boolean(*)(CFRef, char *, long, UInt32))dlsym(RTLD_DEFAULT, "CFStringGetCString");
  cf_release = (void (*)(CFRef))dlsym(RTLD_DEFAULT, "CFRelease");
  return cf_create && cf_cstring && cf_release;
}

static AudioObjectID device_for_uid(const char *uid) {
  if (!load_cf()) return 0;
  CFRef s = cf_create(NULL, uid, CF_UTF8);
  if (s == NULL) return 0;
  AudioObjectPropertyAddress a = {SEL_TRANSLATE_UID, SCOPE_GLOBAL, 0};
  AudioObjectID dev = 0;
  UInt32 size = sizeof(dev);
  if (real_GetData(SYSTEM_OBJECT, &a, sizeof(s), &s, &size, &dev) != 0) dev = 0;
  cf_release(s);
  if (dev != 0) return dev;

  // 'uidd' is missing on older HALs: compare every device's UID.
  AudioObjectPropertyAddress da = {SEL_DEVICES, SCOPE_GLOBAL, 0};
  AudioObjectID ids[64];
  size = sizeof(ids);
  if (real_GetData(SYSTEM_OBJECT, &da, 0, NULL, &size, ids) != 0) return 0;
  for (UInt32 i = 0; i < size / sizeof(AudioObjectID) && dev == 0; i++) {
    AudioObjectPropertyAddress ua = {SEL_DEVICE_UID, SCOPE_GLOBAL, 0};
    CFRef u = NULL;
    UInt32 us = sizeof(u);
    if (real_GetData(ids[i], &ua, 0, NULL, &us, &u) != 0 || u == NULL) continue;
    char got[512];
    if (cf_cstring(u, got, sizeof(got), CF_UTF8) && strcmp(got, uid) == 0) dev = ids[i];
    cf_release(u);
  }
  return dev;
}

// The Simulator's selected input device. audiosettings.plist names it by UID;
// "__sim__hostUseSystemDefaultDeviceUID" (EAS) or a UID that does not exist
// means the host's default input, which is 0 when there is none [observed].
static AudioObjectID resolve_selected_input(char *uid, size_t cap) {
  AudioObjectID dev = 0;
  if (read_input_uid(uid, cap) && strcmp(uid, "__sim__hostUseSystemDefaultDeviceUID") != 0) {
    dev = device_for_uid(uid);
  } else if (cap > 0) {
    uid[0] = 0;
  }
  if (dev == 0) dev = get_u32(SYSTEM_OBJECT, SEL_DEFAULT_INPUT, 0);
  return dev;
}

static void refresh_selection_locked(void) {
  uint64_t now = mach_absolute_time();
  if (g_plist_seen != 0 && now < g_next_check) return;
  g_next_check = now + g_check_ticks;
  struct stat st;
  int have = stat(g_plist, &st) == 0;
  if (g_plist_seen == 1 && have && st.st_mtimespec.tv_sec == g_plist_stat.st_mtimespec.tv_sec &&
      st.st_mtimespec.tv_nsec == g_plist_stat.st_mtimespec.tv_nsec &&
      st.st_size == g_plist_stat.st_size && st.st_ino == g_plist_stat.st_ino) {
    return;
  }
  if (g_plist_seen == 2 && !have) return;
  g_plist_seen = have ? 1 : 2;
  if (have) g_plist_stat = st;

  char uid[512];
  AudioObjectID sel = resolve_selected_input(uid, sizeof(uid));
  UInt32 in = sel ? config_buffers(sel, SCOPE_INPUT) : NO_BUFFERS;
  UInt32 out = sel ? config_buffers(sel, SCOPE_OUTPUT) : NO_BUFFERS;
  int has_input = in != NO_BUFFERS && in > 0;
  int output_only = in == 0 && out != NO_BUFFERS && out > 0;
  int strategy = g_forced ? g_forced : has_input ? STRATEGY_REPLACE : STRATEGY_FAKE;
  AudioObjectID target = output_only ? sel : 0;
  if (strategy == g_strategy && sel == g_selected && target == g_fake_target) return;
  g_strategy = strategy;
  g_selected = sel;
  g_fake_target = target;
  g_gen++;
  simmic_health_set(strategy == STRATEGY_FAKE ? SIMMIC_HEALTH_STRATEGY_FAKE
                                              : SIMMIC_HEALTH_STRATEGY_REPLACE);
  simmic_log("selected input %u uid=\"%s\" input buffers=%d output buffers=%d -> %s%s", sel, uid,
             in == NO_BUFFERS ? -1 : (int)in, out == NO_BUFFERS ? -1 : (int)out,
             strategy == STRATEGY_FAKE ? "fake" : "replace", g_forced ? " (forced)" : "");
}

#pragma mark - Device table

#define MAX_DEVICES 128
#define MAX_FAKE_STREAMS 4
// Fake stream IDs: 0x5EE0_0000 | index << 16 | device. HAL object IDs stay
// below 0x10000 [observed].
#define FAKE_STREAM_BASE 0x5EE00000u
#define FAKE_STREAM_MASK 0xFFF00000u

typedef struct {
  AudioObjectID dev;
  unsigned gen;        // g_gen of the probe; 0 = not probed
  int aggregate;
  UInt32 real_in;      // real input buffers (NO_BUFFERS: not a device)
  UInt32 fake_streams; // fake mono input streams we add
} Device;

static Device g_devices[MAX_DEVICES];
static int g_device_count;
static int g_device_evict;  // the table is a cache: evict round-robin when full

static int is_fake_stream(AudioObjectID obj) { return (obj & FAKE_STREAM_MASK) == FAKE_STREAM_BASE; }
static AudioObjectID fake_stream_id(AudioObjectID dev, UInt32 i) {
  return FAKE_STREAM_BASE | (i << 16) | (dev & 0xFFFF);
}
static AudioObjectID device_of_stream(AudioObjectID s) { return s & 0xFFFF; }
static UInt32 index_of_stream(AudioObjectID s) { return (s >> 16) & 0xF; }

static Device *device_locked(AudioObjectID dev, int depth);

static UInt32 fake_streams_locked(AudioObjectID dev, int aggregate, UInt32 in, UInt32 out,
                                  int depth) {
  if (g_strategy != STRATEGY_FAKE || in != 0) return 0;  // never mix fake and real input
  if (!aggregate) {
    if (out == NO_BUFFERS || out == 0) return 0;
    return g_fake_target == 0 || dev == g_fake_target ? 1 : 0;
  }
  if (depth > 0) return 0;
  AudioObjectPropertyAddress a = {SEL_ACTIVE_SUBDEVICES, SCOPE_GLOBAL, 0};
  AudioObjectID subs[16];
  UInt32 size = sizeof(subs);
  if (real_GetData(dev, &a, 0, NULL, &size, subs) != 0) return 1;  // the spike's rule
  UInt32 n = 0;
  for (UInt32 i = 0; i < size / sizeof(AudioObjectID); i++) {
    Device *s = device_locked(subs[i], depth + 1);
    if (s) n += s->fake_streams;
  }
  return n > MAX_FAKE_STREAMS ? MAX_FAKE_STREAMS : n;
}

static Device *find_locked(AudioObjectID dev) {
  for (int i = 0; i < g_device_count; i++) {
    if (g_devices[i].dev == dev) return &g_devices[i];
  }
  return NULL;
}

static Device *device_locked(AudioObjectID dev, int depth) {
  Device *d = find_locked(dev);
  if (d && d->gen == g_gen) return d;
  Device p = {.dev = dev, .gen = g_gen};
  p.aggregate = get_u32(dev, SEL_CLASS, 0) == CLASS_AGGREGATE;
  p.real_in = config_buffers(dev, SCOPE_INPUT);
  UInt32 out = config_buffers(dev, SCOPE_OUTPUT);
  p.fake_streams = fake_streams_locked(dev, p.aggregate, p.real_in, out, depth);
  // Probing an aggregate probes its sub-devices, which can evict entries.
  d = find_locked(dev);
  if (d == NULL) {
    if (g_device_count < MAX_DEVICES) {
      d = &g_devices[g_device_count++];
    } else {
      d = &g_devices[g_device_evict];
      g_device_evict = (g_device_evict + 1) % MAX_DEVICES;
    }
  }
  *d = p;
  if (p.fake_streams || (p.real_in != NO_BUFFERS && p.real_in > 0)) {
    simmic_log("device %u%s: input buffers=%u output buffers=%d -> %s %u", dev,
               p.aggregate ? " (aggregate)" : "", p.real_in, out == NO_BUFFERS ? -1 : (int)out,
               p.fake_streams ? "fake streams" : "replace buffers",
               p.fake_streams ? p.fake_streams : p.real_in);
  }
  return d;
}

// Copies the table entry for `dev`, probing it once per selection.
static int device_info(AudioObjectID dev, Device *out) {
  if (dev == 0 || dev == SYSTEM_OBJECT || is_fake_stream(dev)) return 0;
  pthread_mutex_lock(&g_lock);
  refresh_selection_locked();
  *out = *device_locked(dev, 0);
  pthread_mutex_unlock(&g_lock);
  return 1;
}

static double nominal_rate(AudioObjectID dev) {
  AudioObjectPropertyAddress a = {SEL_NOMINAL_RATE, SCOPE_GLOBAL, 0};
  Float64 rate = 0;
  UInt32 size = sizeof(rate);
  if (real_GetData(dev, &a, 0, NULL, &size, &rate) != 0 || rate <= 0) rate = 48000;
  return rate;
}

static AudioStreamBasicDescription mono_float(double rate) {
  AudioStreamBasicDescription f = {0};
  f.mSampleRate = rate;
  f.mFormatID = kAudioFormatLinearPCM;
  f.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  f.mBytesPerPacket = 4;
  f.mFramesPerPacket = 1;
  f.mBytesPerFrame = 4;
  f.mChannelsPerFrame = 1;
  f.mBitsPerChannel = 32;
  return f;
}

#pragma mark - Fake answers

// Returns 1 and sets *err when the property is ours; 0 to pass through.
// `size_only` asks for the size only.
static int fake_get(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 *ioSize,
                    void *out, int size_only, OSStatus *err) {
  *err = 0;
  if (ioSize == NULL) return 0;
  if (is_fake_stream(obj)) {
    AudioObjectID dev = device_of_stream(obj);
    UInt32 v32 = 0;
    const void *src = &v32;
    UInt32 need = 4;
    AudioStreamBasicDescription f;
    switch (a->mSelector) {
      case SEL_VIRTUAL_FORMAT:
      case SEL_PHYSICAL_FORMAT:
        f = mono_float(nominal_rate(dev));
        src = &f;
        need = sizeof(f);
        break;
      case SEL_DIRECTION: v32 = 1; break;
      case SEL_START_CHANNEL: v32 = 1 + index_of_stream(obj); break;
      case SEL_TERMINAL: v32 = FOURCC('m', 'i', 'c', 'r'); break;
      case SEL_LATENCY: v32 = 0; break;
      case SEL_IS_ACTIVE: v32 = 1; break;
      case SEL_CLASS: v32 = CLASS_STREAM; break;
      case SEL_BASE_CLASS: v32 = CLASS_OBJECT; break;
      case SEL_OWNER: v32 = dev; break;
      default:
        *err = ERR_UNKNOWN_PROPERTY;
        return 1;
    }
    simmic_health_count_fake_prop_read();
    if (size_only) { *ioSize = need; return 1; }
    if (*ioSize < need) { *err = ERR_BAD_SIZE; return 1; }
    memcpy(out, src, need);
    *ioSize = need;
    return 1;
  }

  if (a->mScope != SCOPE_INPUT) return 0;
  Device d;
  if (!device_info(obj, &d) || d.fake_streams == 0) return 0;
  UInt32 k = d.fake_streams, need;
  switch (a->mSelector) {
    case SEL_STREAM_CONFIG: need = (UInt32)(offsetof(AudioBufferList, mBuffers) + k * sizeof(AudioBuffer)); break;
    case SEL_STREAMS: need = 4 * k; break;
    case SEL_STEREO: need = 8; break;
    case SEL_LAYOUT:
      need = (UInt32)(offsetof(AudioChannelLayout, mChannelDescriptions) + k * sizeof(AudioChannelDescription));
      break;
    case SEL_LATENCY:
    case SEL_SAFETY: need = 4; break;
    default: return 0;  // device-wide properties asked in input scope: let the HAL answer
  }
  simmic_health_count_fake_prop_read();
  if (size_only) { *ioSize = need; return 1; }
  if (*ioSize < need) { *err = ERR_BAD_SIZE; return 1; }
  memset(out, 0, need);
  switch (a->mSelector) {
    case SEL_STREAM_CONFIG: {
      AudioBufferList *abl = out;
      abl->mNumberBuffers = k;
      for (UInt32 i = 0; i < k; i++) {
        abl->mBuffers[i].mNumberChannels = 1;
        abl->mBuffers[i].mDataByteSize = 512 * 4;
      }
      break;
    }
    case SEL_STREAMS:
      for (UInt32 i = 0; i < k; i++) ((AudioObjectID *)out)[i] = fake_stream_id(obj, i);
      break;
    case SEL_STEREO:
      ((UInt32 *)out)[0] = 1;
      ((UInt32 *)out)[1] = 1;
      break;
    case SEL_LAYOUT: {
      AudioChannelLayout *l = out;
      l->mChannelLayoutTag = kAudioChannelLayoutTag_UseChannelDescriptions;
      l->mNumberChannelDescriptions = k;
      for (UInt32 i = 0; i < k; i++) l->mChannelDescriptions[i].mChannelLabel = kAudioChannelLabel_Unknown;
      break;
    }
    default:
      break;  // latency and safety offset: 0
  }
  *ioSize = need;
  return 1;
}

static int fake_set(AudioObjectID obj, const AudioObjectPropertyAddress *a) {
  if (is_fake_stream(obj)) return 1;
  if (a->mScope != SCOPE_INPUT) return 0;
  if (a->mSelector != SEL_STEREO && a->mSelector != SEL_LAYOUT && a->mSelector != SEL_STREAM_USAGE) {
    return 0;
  }
  Device d;
  return device_info(obj, &d) && d.fake_streams > 0;
}

#pragma mark - Trace

static const char *fourcc(UInt32 v, char out[12]) {
  char c[4] = {(char)(v >> 24), (char)(v >> 16), (char)(v >> 8), (char)v};
  int ok = 1;
  for (int i = 0; i < 4; i++)
    if (c[i] < 32 || c[i] > 126) ok = 0;
  if (ok) {
    memcpy(out, c, 4);
    out[4] = 0;
  } else {
    snprintf(out, 12, "%x", v);
  }
  return out;
}

static void trace(const char *what, AudioObjectID obj, const AudioObjectPropertyAddress *a,
                  OSStatus err, UInt32 size, const void *data, int faked) {
  if (!g_trace) return;
  char s1[12], s2[12], vals[200] = "";
  if (err == 0 && data && size) {
    const UInt32 *u = data;
    int n = 0;
    for (UInt32 i = 0; i < size / 4 && i < 8 && n >= 0 && n < (int)sizeof(vals); i++) {
      n += snprintf(vals + n, sizeof(vals) - (size_t)n, " %u", u[i]);
    }
  }
  simmic_log("%s%s obj=%u sel=%s scope=%s elem=%u err=%d size=%u vals=[%s]", faked ? "FAKE " : "",
             what, obj, fourcc(a->mSelector, s1), fourcc(a->mScope, s2), a->mElement, (int)err,
             size, vals);
}

#pragma mark - Property hooks

// Each hook first checks faking(): before simmic_hal_start(), and in every
// process where initialize() never ran, it only calls the real function.

static OSStatus hook_GetData(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qs,
                             const void *q, UInt32 *ioSize, void *out) {
  if (!faking() || a == NULL) {
    return real_GetData ? real_GetData(obj, a, qs, q, ioSize, out) : ERR_UNSPECIFIED;
  }
  OSStatus e;
  if (fake_get(obj, a, ioSize, out, 0, &e)) {
    trace("get", obj, a, e, *ioSize, out, 1);
    return e;
  }
  e = real_GetData(obj, a, qs, q, ioSize, out);
  trace("get", obj, a, e, ioSize ? *ioSize : 0, out, 0);
  return e;
}

static OSStatus hook_GetSize(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qs,
                             const void *q, UInt32 *outSize) {
  if (!faking() || a == NULL) {
    return real_GetSize ? real_GetSize(obj, a, qs, q, outSize) : ERR_UNSPECIFIED;
  }
  OSStatus e;
  if (fake_get(obj, a, outSize, NULL, 1, &e)) {
    trace("size", obj, a, e, *outSize, NULL, 1);
    return e;
  }
  e = real_GetSize(obj, a, qs, q, outSize);
  trace("size", obj, a, e, outSize ? *outSize : 0, NULL, 0);
  return e;
}

static Boolean hook_Has(AudioObjectID obj, const AudioObjectPropertyAddress *a) {
  if (!faking() || a == NULL) return real_Has ? real_Has(obj, a) : 0;
  UInt32 size = 0;
  OSStatus e;
  if (fake_get(obj, a, &size, NULL, 1, &e)) return e == 0;
  return real_Has(obj, a);
}

static OSStatus hook_Settable(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                              Boolean *out) {
  if (!faking() || a == NULL || out == NULL) {
    return real_Settable ? real_Settable(obj, a, out) : ERR_UNSPECIFIED;
  }
  if (fake_set(obj, a)) {
    *out = 1;
    return 0;
  }
  return real_Settable(obj, a, out);
}

static OSStatus hook_SetData(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qs,
                             const void *q, UInt32 size, const void *data) {
  if (!faking() || a == NULL) {
    return real_SetData ? real_SetData(obj, a, qs, q, size, data) : ERR_UNSPECIFIED;
  }
  if (a->mSelector == SEL_STREAM_USAGE && a->mScope == SCOPE_INPUT) {
    note_stream_usage(obj, data, size);
  }
  if (fake_set(obj, a)) {
    trace("set", obj, a, 0, size, data, 1);
    return 0;
  }
  OSStatus e = real_SetData(obj, a, qs, q, size, data);
  trace("set", obj, a, e, size, data, 0);
  return e;
}

static OSStatus hook_AddListener(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                 AudioObjectPropertyListenerProc proc, void *client) {
  if (faking() && is_fake_stream(obj)) return 0;
  return real_AddListener ? real_AddListener(obj, a, proc, client) : ERR_UNSPECIFIED;
}

static OSStatus hook_RemoveListener(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                    AudioObjectPropertyListenerProc proc, void *client) {
  if (faking() && is_fake_stream(obj)) return 0;
  return real_RemoveListener ? real_RemoveListener(obj, a, proc, client) : ERR_UNSPECIFIED;
}

#pragma mark - IOProc wrapper

#define MAX_FRAMES 8192
enum { MODE_FAKE = 1, MODE_REPLACE = 2 };

typedef struct {
  AudioDeviceIOProc proc;  // NULL for a block IOProc: the wrapping block calls it
  void *client;
  double rate;
  int mode;
  UInt32 fake_streams;
  UInt32 buffer_frames;    // device buffer size, for an IOProc with no output
  AudioDeviceIOProcID id;
  _Atomic int input_on;    // from kAudioDevicePropertyIOProcStreamUsage ('suse')
  int started;             // audio thread only
  struct {                 // AudioBufferList with room for the fake streams
    UInt32 mNumberBuffers;
    AudioBuffer mBuffers[MAX_FAKE_STREAMS];
  } abl;
  float data[MAX_FRAMES];
} Wrap;

static UInt32 io_frames(const AudioBufferList *l, UInt32 fallback) {
  if (l == NULL || l->mNumberBuffers == 0 || l->mBuffers[0].mDataByteSize == 0) return fallback;
  UInt32 ch = l->mBuffers[0].mNumberChannels ? l->mBuffers[0].mNumberChannels : 1;
  return l->mBuffers[0].mDataByteSize / (ch * 4);
}

static void mark_started(Wrap *w) {
  if (w->started) return;
  w->started = 1;
  simmic_health_set(SIMMIC_HEALTH_INPUT_STARTED);
}

// Audio thread: no allocation, locks, or logging.
static const AudioBufferList *fake_input(Wrap *w, const AudioBufferList *out) {
  UInt32 frames = io_frames(out, w->buffer_frames);
  if (frames > MAX_FRAMES) frames = MAX_FRAMES;
  simmic_source_read(w->data, frames, w->rate);
  w->abl.mNumberBuffers = w->fake_streams;
  for (UInt32 i = 0; i < w->fake_streams; i++) {
    w->abl.mBuffers[i].mNumberChannels = 1;
    w->abl.mBuffers[i].mDataByteSize = frames * 4;
    w->abl.mBuffers[i].mData = w->data;
  }
  mark_started(w);
  return (const AudioBufferList *)&w->abl;
}

// Audio thread. Writes our mono signal into every channel of the real input
// buffers (Float32), or exact silence when the input stream is off. The host
// microphone never passes through.
static void replace_input(Wrap *w, const AudioBufferList *in) {
  if (in == NULL) return;
  int on = atomic_load_explicit(&w->input_on, memory_order_relaxed);
  UInt32 frames = 0;
  if (on) {
    frames = io_frames(in, w->buffer_frames);
    if (frames > MAX_FRAMES) frames = MAX_FRAMES;
    simmic_source_read(w->data, frames, w->rate);
    mark_started(w);
  }
  for (UInt32 b = 0; b < in->mNumberBuffers; b++) {
    float *dst = in->mBuffers[b].mData;
    if (dst == NULL) continue;
    UInt32 ch = in->mBuffers[b].mNumberChannels ? in->mBuffers[b].mNumberChannels : 1;
    UInt32 n = in->mBuffers[b].mDataByteSize / (ch * 4);
    for (UInt32 i = 0; i < n; i++) {
      float v = i < frames ? w->data[i] : 0.0f;
      for (UInt32 c = 0; c < ch; c++) dst[i * ch + c] = v;
    }
  }
}

static const AudioBufferList *wrap_input(Wrap *w, const AudioBufferList *in,
                                         const AudioBufferList *out) {
  if (w->mode == MODE_REPLACE) {
    replace_input(w, in);
    return in;
  }
  if (atomic_load_explicit(&w->input_on, memory_order_relaxed)) return fake_input(w, out);
  return in;
}

static OSStatus wrap_proc(AudioObjectID dev, const AudioTimeStamp *now, const AudioBufferList *in,
                          const AudioTimeStamp *inTime, AudioBufferList *out,
                          const AudioTimeStamp *outTime, void *ctx) {
  Wrap *w = ctx;
  return w->proc(dev, now, wrap_input(w, in, out), inTime, out, outTime, w->client);
}

// Wraps are never freed: the HAL can call an IOProc until it is destroyed,
// and AudioDeviceDestroyIOProcID is not hooked. This list only maps 'suse'
// sets to wraps, so it keeps the newest ones.
#define MAX_WRAPS 32
static Wrap *g_wraps[MAX_WRAPS];
static int g_wrap_next;

static void register_wrap(Wrap *w) {
  pthread_mutex_lock(&g_lock);
  g_wraps[g_wrap_next] = w;
  g_wrap_next = (g_wrap_next + 1) % MAX_WRAPS;
  pthread_mutex_unlock(&g_lock);
  simmic_health_set(SIMMIC_HEALTH_IOPROC_WRAPPED);
  simmic_health_count_ioproc_wrap();
}

// AudioHardwareIOProcStreamUsage: { void *mIOProc; UInt32 mNumberStreams; UInt32 mStreamIsOn[]; }
static void note_stream_usage(AudioObjectID dev, const void *data, UInt32 size) {
  if (data == NULL || size < 16) return;
  void *id = *(void *const *)data;
  UInt32 n = *(const UInt32 *)((const char *)data + 8);
  const UInt32 *on = (const UInt32 *)((const char *)data + 12);
  int any = 0;
  for (UInt32 i = 0; i < n && 12 + 4 * (i + 1) <= size; i++) any |= on[i] != 0;
  pthread_mutex_lock(&g_lock);
  for (int i = 0; i < MAX_WRAPS; i++) {
    Wrap *w = g_wraps[i];
    if (w == NULL || (void *)w->id != id) continue;
    // A live mic does not replay old sound: drop ring data when input starts.
    if (any && !atomic_load(&w->input_on)) simmic_source_input_started();
    atomic_store(&w->input_on, any);
    simmic_log("input stream %s on device %u", any ? "on" : "off", dev);
  }
  pthread_mutex_unlock(&g_lock);
}

// NULL when the device needs no wrapper. *refuse is set when it has real
// input but no wrapper could be made: the IOProc is then refused rather than
// let the host microphone through.
static Wrap *new_wrap(AudioObjectID dev, int *refuse) {
  *refuse = 0;
  Device d;
  if (!device_info(dev, &d)) return NULL;
  int mode = 0;
  if (d.fake_streams > 0) mode = MODE_FAKE;
  else if (d.real_in != NO_BUFFERS && d.real_in > 0) mode = MODE_REPLACE;
  if (mode == 0) return NULL;
  Wrap *w = calloc(1, sizeof(Wrap));
  if (w == NULL) {
    *refuse = mode == MODE_REPLACE;
    return NULL;
  }
  w->rate = nominal_rate(dev);
  w->mode = mode;
  w->fake_streams = d.fake_streams;
  w->buffer_frames = get_u32(dev, SEL_BUFFER_FRAMES, 512);
  atomic_init(&w->input_on, 1);  // until the client says otherwise
  simmic_log("IOProc on device %u: %s, %u streams, %.0f Hz", dev,
             mode == MODE_FAKE ? "fake input" : "replace input",
             mode == MODE_FAKE ? d.fake_streams : d.real_in, w->rate);
  return w;
}

static OSStatus hook_CreateIOProc(AudioObjectID dev, AudioDeviceIOProc proc, void *client,
                                  AudioDeviceIOProcID *outID) {
  if (!faking() || proc == NULL || outID == NULL) {
    return real_CreateIOProc ? real_CreateIOProc(dev, proc, client, outID) : ERR_UNSPECIFIED;
  }
  int refuse;
  Wrap *w = new_wrap(dev, &refuse);
  if (refuse) return ERR_UNSPECIFIED;
  if (w == NULL) return real_CreateIOProc(dev, proc, client, outID);
  w->proc = proc;
  w->client = client;
  OSStatus e = real_CreateIOProc(dev, wrap_proc, w, outID);
  if (e == 0) {
    w->id = *outID;
    register_wrap(w);
  }
  simmic_log("createIOProc dev=%u err=%d wrapped=1", dev, (int)e);
  return e;
}

static OSStatus hook_CreateIOProcBlock(AudioDeviceIOProcID *outID, AudioObjectID dev,
                                       dispatch_queue_t q, AudioDeviceIOBlock block) {
  if (!faking() || block == NULL || outID == NULL) {
    return real_CreateIOProcBlock ? real_CreateIOProcBlock(outID, dev, q, block) : ERR_UNSPECIFIED;
  }
  int refuse;
  Wrap *w = new_wrap(dev, &refuse);
  if (refuse) return ERR_UNSPECIFIED;
  if (w == NULL) return real_CreateIOProcBlock(outID, dev, q, block);
  // The HAL copies `wrapped`, and that copy retains `block`.
  AudioDeviceIOBlock wrapped = ^(const AudioTimeStamp *now, const AudioBufferList *in,
                                 const AudioTimeStamp *inTime, AudioBufferList *out,
                                 const AudioTimeStamp *outTime) {
    block(now, wrap_input(w, in, out), inTime, out, outTime);
  };
  OSStatus e = real_CreateIOProcBlock(outID, dev, q, wrapped);
  if (e == 0) {
    w->id = *outID;
    register_wrap(w);
  }
  simmic_log("createIOProcBlock dev=%u err=%d wrapped=1", dev, (int)e);
  return e;
}

static OSStatus hook_DevStart(AudioObjectID dev, AudioDeviceIOProcID id) {
  if (!real_DevStart) return ERR_UNSPECIFIED;
  OSStatus e = real_DevStart(dev, id);
  if (faking()) simmic_log("deviceStart dev=%u err=%d", dev, (int)e);
  return e;
}

static OSStatus hook_DevStop(AudioObjectID dev, AudioDeviceIOProcID id) {
  if (!real_DevStop) return ERR_UNSPECIFIED;
  OSStatus e = real_DevStop(dev, id);
  if (faking()) simmic_log("deviceStop dev=%u err=%d", dev, (int)e);
  return e;
}

#pragma mark - Start

static int bind_reals(void);

void simmic_hal_start(void) {
  if (!bind_reals()) {
    simmic_log("CoreAudio HAL functions missing: hooks stay off");
    return;
  }
  const char *t = getenv("SIMMIC_TRACE");
  g_trace = t && strcmp(t, "1") == 0;
  const char *in = getenv("SIMMIC_INPUT");
  if (in && strcmp(in, "fake") == 0) g_forced = STRATEGY_FAKE;
  if (in && strcmp(in, "replace") == 0) g_forced = STRATEGY_REPLACE;
  const char *dir = getenv("SIMULATOR_SHARED_RESOURCES_DIRECTORY");
  snprintf(g_plist, sizeof(g_plist), "%s/var/run/simulatoraudio/audiosettings.plist",
           dir && *dir ? dir : "/nonexistent");
  mach_timebase_info_data_t tb;
  mach_timebase_info(&tb);
  g_check_ticks = 100000000ull * tb.denom / tb.numer;  // 100 ms
  simmic_log("hooks on, input=%s", g_forced == STRATEGY_FAKE      ? "fake"
                                   : g_forced == STRATEGY_REPLACE ? "replace"
                                                                  : "auto");
  // The selection is resolved on the first HAL call, not here: this runs in
  // a constructor, before CoreFoundation is initialized.
  atomic_store_explicit(&g_fake, 1, memory_order_release);
}

#pragma mark - dyld interposing

// dyld applies these tuples when the image is loaded at launch, also to calls
// between system libraries in the shared cache, so no GOT or stub patching is
// needed. The real functions are weak flat-namespace imports (-U in
// build.sh), so the image still links only libSystem. dyld does not
// interpose references from the image that declares the tuples, so
// &AudioObjectGetPropertyData below is the original function.
#define REAL_IMPORT __attribute__((weak_import, visibility("default")))
extern void AudioObjectGetPropertyData(void) REAL_IMPORT;
extern void AudioObjectGetPropertyDataSize(void) REAL_IMPORT;
extern void AudioObjectHasProperty(void) REAL_IMPORT;
extern void AudioObjectIsPropertySettable(void) REAL_IMPORT;
extern void AudioObjectSetPropertyData(void) REAL_IMPORT;
extern void AudioObjectAddPropertyListener(void) REAL_IMPORT;
extern void AudioObjectRemovePropertyListener(void) REAL_IMPORT;
extern void AudioDeviceCreateIOProcID(void) REAL_IMPORT;
extern void AudioDeviceCreateIOProcIDWithBlock(void) REAL_IMPORT;
extern void AudioDeviceStart(void) REAL_IMPORT;
extern void AudioDeviceStop(void) REAL_IMPORT;

typedef struct {
  const void *replacement;
  const void *replacee;
} Interpose;

#define INTERPOSE(hook, real) {(const void *)(hook), (const void *)(real)}
__attribute__((used, section("__DATA,__interpose"))) static const Interpose g_interpose[] = {
    INTERPOSE(hook_GetData, AudioObjectGetPropertyData),
    INTERPOSE(hook_GetSize, AudioObjectGetPropertyDataSize),
    INTERPOSE(hook_Has, AudioObjectHasProperty),
    INTERPOSE(hook_Settable, AudioObjectIsPropertySettable),
    INTERPOSE(hook_SetData, AudioObjectSetPropertyData),
    INTERPOSE(hook_AddListener, AudioObjectAddPropertyListener),
    INTERPOSE(hook_RemoveListener, AudioObjectRemovePropertyListener),
    INTERPOSE(hook_CreateIOProc, AudioDeviceCreateIOProcID),
    INTERPOSE(hook_CreateIOProcBlock, AudioDeviceCreateIOProcIDWithBlock),
    INTERPOSE(hook_DevStart, AudioDeviceStart),
    INTERPOSE(hook_DevStop, AudioDeviceStop),
};

// dyld applies __interpose in every process that loads this image, also when
// the loader never calls initialize(). So the real pointers are set in a
// constructor, unconditionally, and a hook can never call through NULL
// [observed: SpringBoard crashed in hook_GetData when they were set only in
// initialize()]. initialize() also runs from a constructor, and the order of
// constructors in different source files follows the link order, not the
// priority [observed], so simmic_hal_start() binds them too.
static int bind_reals(void) {
  real_GetData = (GetData_t)AudioObjectGetPropertyData;
  real_GetSize = (GetSize_t)AudioObjectGetPropertyDataSize;
  real_Has = (Has_t)AudioObjectHasProperty;
  real_Settable = (Settable_t)AudioObjectIsPropertySettable;
  real_SetData = (SetData_t)AudioObjectSetPropertyData;
  real_AddListener = (Listener_t)AudioObjectAddPropertyListener;
  real_RemoveListener = (Listener_t)AudioObjectRemovePropertyListener;
  real_CreateIOProc = (CreateIOProc_t)AudioDeviceCreateIOProcID;
  real_CreateIOProcBlock = (CreateIOProcBlock_t)AudioDeviceCreateIOProcIDWithBlock;
  real_DevStart = (DevStart_t)AudioDeviceStart;
  real_DevStop = (DevStart_t)AudioDeviceStop;
  int all = real_GetData && real_GetSize && real_Has && real_Settable && real_SetData &&
            real_AddListener && real_RemoveListener && real_CreateIOProc &&
            real_CreateIOProcBlock && real_DevStart && real_DevStop;
  simmic_health_set(all ? SIMMIC_HEALTH_HOOKS_BOUND : SIMMIC_HEALTH_MISSING_SYMBOL);
  return all;
}

__attribute__((constructor)) static void simmic_interpose_bind_reals(void) { (void)bind_reals(); }
