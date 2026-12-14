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
//   replace  The selected input device has real input. Nothing is faked.
//   fake     The selected input device has no input (EAS has no input device
//            at all). The selected device gets one fake mono Float32 input
//            stream, and every aggregate that contains it gets one fake
//            stream per faked sub-device. The IOProc wrapper gives the app an
//            input buffer list for those streams.
// Every IOProc is wrapped. When the HAL delivers real input buffers, the
// wrapper overwrites them with ring audio or exact silence, so the host
// microphone never reaches the app, whatever the strategy or the cache says.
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
//
// Locks: g_lock and g_wrap_lock guard memory only. Every HAL, CoreFoundation,
// dlsym, and file call runs without them, so a HAL thread that waits for one
// of our locks can never hold a lock that our call waits for. dyld also
// interposes calls inside the HAL, so a HAL call we make can enter our hooks
// again on the same thread; the probe guard sends those straight through.

#include "simmic.h"

#include <CoreAudio/CoreAudioTypes.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <mach/mach_time.h>
#include <math.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stddef.h>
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

// The real functions: weak flat-namespace imports (-U in build.sh), so the
// image links only libSystem and a missing function is NULL, never a load
// failure. dyld does not interpose references from the image that declares
// the __interpose tuples, so calls from this file reach the originals. They
// need no constructor, so a hook never sees an unbound function.
#define REAL_IMPORT __attribute__((weak_import, visibility("default")))
extern OSStatus AudioObjectGetPropertyData(AudioObjectID, const AudioObjectPropertyAddress *,
                                           UInt32, const void *, UInt32 *, void *) REAL_IMPORT;
extern OSStatus AudioObjectGetPropertyDataSize(AudioObjectID, const AudioObjectPropertyAddress *,
                                               UInt32, const void *, UInt32 *) REAL_IMPORT;
extern Boolean AudioObjectHasProperty(AudioObjectID, const AudioObjectPropertyAddress *) REAL_IMPORT;
extern OSStatus AudioObjectIsPropertySettable(AudioObjectID, const AudioObjectPropertyAddress *,
                                              Boolean *) REAL_IMPORT;
extern OSStatus AudioObjectSetPropertyData(AudioObjectID, const AudioObjectPropertyAddress *,
                                           UInt32, const void *, UInt32, const void *) REAL_IMPORT;
extern OSStatus AudioObjectAddPropertyListener(AudioObjectID, const AudioObjectPropertyAddress *,
                                               AudioObjectPropertyListenerProc, void *) REAL_IMPORT;
extern OSStatus AudioObjectRemovePropertyListener(AudioObjectID, const AudioObjectPropertyAddress *,
                                                  AudioObjectPropertyListenerProc, void *) REAL_IMPORT;
extern OSStatus AudioDeviceCreateIOProcID(AudioObjectID, AudioDeviceIOProc, void *,
                                          AudioDeviceIOProcID *) REAL_IMPORT;
extern OSStatus AudioDeviceCreateIOProcIDWithBlock(AudioDeviceIOProcID *, AudioObjectID,
                                                   dispatch_queue_t, AudioDeviceIOBlock) REAL_IMPORT;
extern OSStatus AudioDeviceDestroyIOProcID(AudioObjectID, AudioDeviceIOProcID) REAL_IMPORT;
extern OSStatus AudioDeviceStart(AudioObjectID, AudioDeviceIOProcID) REAL_IMPORT;
extern OSStatus AudioDeviceStop(AudioObjectID, AudioDeviceIOProcID) REAL_IMPORT;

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
#define ERR_UNKNOWN_PROPERTY ((OSStatus)FOURCC('w', 'h', 'o', '?'))
#define ERR_BAD_SIZE ((OSStatus)FOURCC('!', 's', 'i', 'z'))
#define ERR_UNSPECIFIED ((OSStatus)FOURCC('w', 'h', 'a', 't'))
#define SYSTEM_OBJECT 1u
#define NO_BUFFERS UINT32_MAX  // config_buffers() could not read the property

// 0 until simmic_hal_start(): every hook then calls the real function and
// logs nothing. Set once, never cleared.
static _Atomic int g_fake;
// Set if simmic_hal_start() fails inside a scoped process: IOProc creation
// fails closed rather than passing host microphone input through.
static _Atomic int g_fail_closed;
static int g_trace;

static inline int faking(void) { return atomic_load_explicit(&g_fake, memory_order_acquire); }
static inline int fail_closed(void) {
  return atomic_load_explicit(&g_fail_closed, memory_order_acquire);
}

typedef struct {
  void *id;  // mIOProc
  int any;   // 1 when a stream in the list is on
} Usage;
static int parse_stream_usage(const void *data, UInt32 size, UInt32 device_streams, Usage *out);
static void commit_stream_usage(AudioObjectID dev, const Usage *u);
static void refresh_wrap_format(AudioObjectID dev);
static void note_format(AudioObjectID dev, UInt32 sel, const void *data, UInt32 size);

#pragma mark - Probe guard

// Counts this thread's own probes. pthread TSD, not _Thread_local: the first
// access to a dyld TLV allocates, and a hook can run on the audio thread.
static pthread_key_t g_probe_key;

static int in_probe(void) { return pthread_getspecific(g_probe_key) != NULL; }

static void probe_enter(void) {
  uintptr_t n = (uintptr_t)pthread_getspecific(g_probe_key);
  pthread_setspecific(g_probe_key, (void *)(n + 1));
}

static void probe_exit(void) {
  uintptr_t n = (uintptr_t)pthread_getspecific(g_probe_key);
  pthread_setspecific(g_probe_key, (void *)(n ? n - 1 : 0));
}

#pragma mark - HAL reads (no locks held)

static UInt32 config_buffers(AudioObjectID dev, UInt32 scope) {
  AudioObjectPropertyAddress a = {SEL_STREAM_CONFIG, scope, 0};
  UInt32 size = 0;
  if (AudioObjectGetPropertyDataSize(dev, &a, 0, NULL, &size) != 0 || size < sizeof(UInt32)) {
    return NO_BUFFERS;
  }
  AudioBufferList *abl = calloc(1, size);
  if (abl == NULL) return NO_BUFFERS;
  OSStatus e = AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, abl);
  UInt32 n = e == 0 ? abl->mNumberBuffers : NO_BUFFERS;
  free(abl);
  return n;
}

static UInt32 get_u32(AudioObjectID obj, UInt32 sel, UInt32 fallback) {
  AudioObjectPropertyAddress a = {sel, SCOPE_GLOBAL, 0};
  UInt32 v = 0, size = sizeof(v);
  if (AudioObjectGetPropertyData(obj, &a, 0, NULL, &size, &v) != 0 || size != sizeof(v)) return fallback;
  return v;
}

static double nominal_rate(AudioObjectID dev) {
  AudioObjectPropertyAddress a = {SEL_NOMINAL_RATE, SCOPE_GLOBAL, 0};
  Float64 rate = 0;
  UInt32 size = sizeof(rate);
  if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, &rate) != 0 || size != sizeof(rate) ||
      !isfinite(rate) || rate <= 0.0) {
    rate = 48000;
  }
  return rate;
}

static UInt32 buffer_frames(AudioObjectID dev) {
  UInt32 n = get_u32(dev, SEL_BUFFER_FRAMES, 512);
  return n ? n : 512;
}

#pragma mark - CoreFoundation

// Resolved at run time (LLP 0007: link libSystem only). CoreAudio links
// CoreFoundation, so it is loaded in every process that calls the HAL.
typedef const void *CFRef;
#define CF_UTF8 0x08000100u
typedef struct {
  CFRef (*str_create)(CFRef, const char *, UInt32);
  Boolean (*str_cstring)(CFRef, char *, long, UInt32);
  void (*release)(CFRef);
  CFRef (*data_create)(CFRef, const UInt8 *, long);
  CFRef (*plist_create)(CFRef, CFRef, unsigned long, long *, CFRef *);
  CFRef (*dict_get)(CFRef, const void *);
  unsigned long (*type_of)(CFRef);
  unsigned long (*dict_type)(void);
  unsigned long (*str_type)(void);
} CFFuncs;
static CFFuncs cf;
static _Atomic int g_cf_state;  // 0 not loaded, 1 one thread stores `cf`, 2 ready
static int resolve_cf(CFFuncs *c);

// No lock around dlsym: a thread that holds the dyld lock can call a hook.
// Each thread resolves into its own copy; the first one publishes it.
static int load_cf(void) {
  if (atomic_load_explicit(&g_cf_state, memory_order_acquire) == 2) return 1;
  CFFuncs mine;
  if (!resolve_cf(&mine)) return 0;
  int expected = 0;
  if (atomic_compare_exchange_strong(&g_cf_state, &expected, 1)) {
    cf = mine;
    atomic_store_explicit(&g_cf_state, 2, memory_order_release);
  }
  // The publishing thread only copies a struct: wait for it.
  while (atomic_load_explicit(&g_cf_state, memory_order_acquire) != 2) {
    sched_yield();
  }
  return 1;
}

static int resolve_cf(CFFuncs *c) {
  c->str_create = (CFRef(*)(CFRef, const char *, UInt32))dlsym(RTLD_DEFAULT, "CFStringCreateWithCString");
  c->str_cstring = (Boolean(*)(CFRef, char *, long, UInt32))dlsym(RTLD_DEFAULT, "CFStringGetCString");
  c->release = (void (*)(CFRef))dlsym(RTLD_DEFAULT, "CFRelease");
  c->data_create = (CFRef(*)(CFRef, const UInt8 *, long))dlsym(RTLD_DEFAULT, "CFDataCreate");
  c->plist_create = (CFRef(*)(CFRef, CFRef, unsigned long, long *, CFRef *))dlsym(
      RTLD_DEFAULT, "CFPropertyListCreateWithData");
  c->dict_get = (CFRef(*)(CFRef, const void *))dlsym(RTLD_DEFAULT, "CFDictionaryGetValue");
  c->type_of = (unsigned long (*)(CFRef))dlsym(RTLD_DEFAULT, "CFGetTypeID");
  c->dict_type = (unsigned long (*)(void))dlsym(RTLD_DEFAULT, "CFDictionaryGetTypeID");
  c->str_type = (unsigned long (*)(void))dlsym(RTLD_DEFAULT, "CFStringGetTypeID");
  return c->str_create && c->str_cstring && c->release && c->data_create && c->plist_create &&
         c->dict_get && c->type_of && c->dict_type && c->str_type;
}

#pragma mark - Selected input device and strategy

enum { STRATEGY_FAKE = 1, STRATEGY_REPLACE = 2 };

typedef struct {
  unsigned gen;            // bumped on every change; 0 = not resolved yet
  int strategy;
  AudioObjectID selected;  // the Simulator's selected input device, 0 = none
  // The one device that gets a fake input, or 0 for every output-only device
  // (no input device selected, or the selected device has no output either).
  AudioObjectID target;
} Selection;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;  // memory only: the state below
static Selection g_sel;
static struct stat g_plist_stat;
static int g_plist_have;
static char g_plist_uid[512];  // explicit configured UID, or "" for host default
static int g_sel_has_input;    // whether g_sel.selected last reported input buffers
static uint64_t g_next_check;

// Set once by simmic_hal_start(), read only after.
static int g_forced;        // SIMMIC_INPUT=fake|replace, 0 for auto
static char g_plist[1024];  // the Simulator's audiosettings.plist
static uint64_t g_check_ticks, g_ttl_ticks;

// Reads sim_input_device_uid from audiosettings.plist (XML or binary).
static int read_input_uid(char *uid, size_t cap) {
  uid[0] = 0;
  int fd;
  do {
    fd = open(g_plist, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return 0;
  const size_t max = 64 * 1024;
  UInt8 *buf = malloc(max);
  size_t n = 0;
  while (buf && n < max) {
    ssize_t r = read(fd, buf + n, max - n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) break;
    n += (size_t)r;
  }
  close(fd);
  int found = 0;
  if (buf && n > 0 && n < max && load_cf()) {
    CFRef data = cf.data_create(NULL, buf, (long)n);
    CFRef plist = data ? cf.plist_create(NULL, data, 0, NULL, NULL) : NULL;
    CFRef key = cf.str_create(NULL, "sim_input_device_uid", CF_UTF8);
    if (plist && key && cf.type_of(plist) == cf.dict_type()) {
      CFRef v = cf.dict_get(plist, key);
      found = v && cf.type_of(v) == cf.str_type() && cf.str_cstring(v, uid, (long)cap, CF_UTF8) &&
              uid[0] != 0;
    }
    if (key) cf.release(key);
    if (plist) cf.release(plist);
    if (data) cf.release(data);
  }
  free(buf);
  if (!found) uid[0] = 0;
  return found;
}

static AudioObjectID device_for_uid(const char *uid) {
  if (!load_cf()) return 0;
  CFRef s = cf.str_create(NULL, uid, CF_UTF8);
  if (s == NULL) return 0;
  AudioObjectPropertyAddress a = {SEL_TRANSLATE_UID, SCOPE_GLOBAL, 0};
  AudioObjectID dev = 0;
  UInt32 size = sizeof(dev);
  if (AudioObjectGetPropertyData(SYSTEM_OBJECT, &a, sizeof(s), &s, &size, &dev) != 0) dev = 0;
  cf.release(s);
  if (dev != 0) return dev;

  // 'uidd' is missing on older HALs: compare every device's UID.
  AudioObjectPropertyAddress da = {SEL_DEVICES, SCOPE_GLOBAL, 0};
  AudioObjectID ids[64];
  size = sizeof(ids);
  if (AudioObjectGetPropertyData(SYSTEM_OBJECT, &da, 0, NULL, &size, ids) != 0) return 0;
  if (size > sizeof(ids)) size = sizeof(ids);
  UInt32 count = size / (UInt32)sizeof(AudioObjectID);
  for (UInt32 i = 0; i < count && dev == 0; i++) {
    AudioObjectPropertyAddress ua = {SEL_DEVICE_UID, SCOPE_GLOBAL, 0};
    CFRef u = NULL;
    UInt32 us = sizeof(u);
    if (AudioObjectGetPropertyData(ids[i], &ua, 0, NULL, &us, &u) != 0 || u == NULL) continue;
    char got[512];
    if (cf.str_cstring(u, got, (long)sizeof(got), CF_UTF8) && strcmp(got, uid) == 0) dev = ids[i];
    cf.release(u);
  }
  return dev;
}

// The Simulator's selected input device. audiosettings.plist names it by UID;
// "__sim__hostUseSystemDefaultDeviceUID" (EAS), no plist, or a UID that does
// not exist means the host's default input, which is 0 when there is none
// [observed]. `explicit_uid` receives the configured non-default UID (or "").
static AudioObjectID resolve_selected_input(int have_plist, char *uid, size_t cap,
                                            char *explicit_uid, size_t explicit_cap) {
  AudioObjectID dev = 0;
  uid[0] = 0;
  explicit_uid[0] = 0;
  if (have_plist && read_input_uid(uid, cap) &&
      strcmp(uid, "__sim__hostUseSystemDefaultDeviceUID") != 0) {
    strlcpy(explicit_uid, uid, explicit_cap);
    dev = device_for_uid(explicit_uid);
  }
  if (dev == 0) dev = get_u32(SYSTEM_OBJECT, SEL_DEFAULT_INPUT, 0);
  return dev;
}

static int same_stat(const struct stat *a, const struct stat *b) {
  return a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec &&
         a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec && a->st_size == b->st_size &&
         a->st_ino == b->st_ino;
}

// At most every 100 ms: read the plist again when it changed, and revalidate
// the resolved HAL device (configured UID or host default) plus its input
// stream availability so unplugging or replugging a mic updates the strategy.
static void refresh_selection(void) {
  uint64_t now = mach_absolute_time();
  pthread_mutex_lock(&g_lock);
  int resolved = g_sel.gen != 0;
  int due = !resolved || now >= g_next_check;
  if (due) g_next_check = now + g_check_ticks;
  struct stat prev = g_plist_stat;
  int prev_have = g_plist_have, prev_has_input = g_sel_has_input;
  char prev_uid[512];
  strlcpy(prev_uid, g_plist_uid, sizeof(prev_uid));
  AudioObjectID prev_sel = g_sel.selected;
  pthread_mutex_unlock(&g_lock);
  if (!due) return;

  struct stat st;
  int have = stat(g_plist, &st) == 0;
  int same_file = have == prev_have && (!have || same_stat(&st, &prev));
  if (resolved && same_file) {
    // Revalidate the configured UID (if any) and host default without re-reading disk.
    probe_enter();
    AudioObjectID now_sel = prev_uid[0] ? device_for_uid(prev_uid) : 0;
    if (now_sel == 0) now_sel = get_u32(SYSTEM_OBJECT, SEL_DEFAULT_INPUT, 0);
    UInt32 now_in = now_sel ? config_buffers(now_sel, SCOPE_INPUT) : NO_BUFFERS;
    int now_has_input = now_in != NO_BUFFERS && now_in > 0;
    probe_exit();
    if (now_sel == prev_sel && now_has_input == prev_has_input) return;
  }

  char uid[512];
  char explicit_uid[512];
  probe_enter();
  AudioObjectID sel =
      resolve_selected_input(have, uid, sizeof(uid), explicit_uid, sizeof(explicit_uid));
  UInt32 in = sel ? config_buffers(sel, SCOPE_INPUT) : NO_BUFFERS;
  UInt32 out = sel ? config_buffers(sel, SCOPE_OUTPUT) : NO_BUFFERS;
  probe_exit();

  int has_input = in != NO_BUFFERS && in > 0;
  int output_only = in == 0 && out != NO_BUFFERS && out > 0;
  int strategy = has_input ? STRATEGY_REPLACE : STRATEGY_FAKE;
  int refused = 0;
  if (g_forced == STRATEGY_REPLACE) strategy = STRATEGY_REPLACE;
  // A fake next to a real mic makes the aggregate rebuild in a loop [observed
  // in the spike], so a forced fake gives way to replace there.
  if (g_forced == STRATEGY_FAKE) refused = has_input;
  AudioObjectID target = output_only ? sel : 0;

  pthread_mutex_lock(&g_lock);
  g_plist_have = have;
  if (have) g_plist_stat = st;
  strlcpy(g_plist_uid, explicit_uid, sizeof(g_plist_uid));
  g_sel_has_input = has_input;
  int changed = g_sel.gen == 0 || strategy != g_sel.strategy || sel != g_sel.selected ||
                target != g_sel.target;
  if (changed) {
    g_sel.gen++;
    g_sel.strategy = strategy;
    g_sel.selected = sel;
    g_sel.target = target;
  }
  pthread_mutex_unlock(&g_lock);
  if (!changed) return;
  simmic_health_set(strategy == STRATEGY_FAKE ? SIMMIC_HEALTH_STRATEGY_FAKE
                                              : SIMMIC_HEALTH_STRATEGY_REPLACE);
  simmic_log("selected input %u uid=\"%s\" input buffers=%d output buffers=%d -> %s%s", sel, uid,
             in == NO_BUFFERS ? -1 : (int)in, out == NO_BUFFERS ? -1 : (int)out,
             strategy == STRATEGY_FAKE ? "fake" : "replace",
             refused ? " (SIMMIC_INPUT=fake refused: the selected input is a real mic)"
             : g_forced ? " (forced)" : "");
}

#pragma mark - Device table

#define MAX_DEVICES 128
#define MAX_FAKE_STREAMS 4
// Fake stream IDs: 0x5EC0_0000 | index << 20 | device. The device keeps 20
// bits; HAL object IDs stay far below that [observed: below 0x10000].
#define FAKE_STREAM_BASE 0x5EC00000u
#define FAKE_STREAM_MASK 0xFFC00000u
#define FAKE_DEVICE_MASK 0x000FFFFFu

typedef struct {
  AudioObjectID dev;
  unsigned gen;         // g_sel.gen of the probe; 0 = empty or invalidated
  uint64_t at;          // mach time of the probe: entries expire after 250 ms
  int aggregate;
  UInt32 real_in;       // real input buffers (NO_BUFFERS: not a device)
  UInt32 fake_streams;  // fake mono input streams we add
} Device;

static Device g_devices[MAX_DEVICES];
static int g_device_count;
static int g_device_evict;  // the table is a cache: evict round-robin when full

static int is_fake_stream(AudioObjectID obj) { return (obj & FAKE_STREAM_MASK) == FAKE_STREAM_BASE; }
static AudioObjectID fake_stream_id(AudioObjectID dev, UInt32 i) {
  return FAKE_STREAM_BASE | (i << 20) | (dev & FAKE_DEVICE_MASK);
}
static AudioObjectID device_of_stream(AudioObjectID s) { return s & FAKE_DEVICE_MASK; }
static UInt32 index_of_stream(AudioObjectID s) { return (s >> 20) & 3u; }

static Device *find_locked(AudioObjectID dev) {
  for (int i = 0; i < g_device_count; i++) {
    if (g_devices[i].dev == dev) return &g_devices[i];
  }
  return NULL;
}

// Returns 1 when the entry is new or its answer changed.
static int store_device(const Device *p) {
  int changed = 1;
  pthread_mutex_lock(&g_lock);
  if (p->gen == g_sel.gen) {  // a probe for an old selection is dropped
    Device *d = find_locked(p->dev);
    if (d == NULL) {
      if (g_device_count < MAX_DEVICES) {
        d = &g_devices[g_device_count++];
      } else {
        d = &g_devices[g_device_evict];
        g_device_evict = (g_device_evict + 1) % MAX_DEVICES;
      }
    } else {
      changed = d->aggregate != p->aggregate || d->real_in != p->real_in ||
                d->fake_streams != p->fake_streams;
    }
    *d = *p;
  }
  pthread_mutex_unlock(&g_lock);
  return changed;
}

static void invalidate_device(AudioObjectID dev) {
  pthread_mutex_lock(&g_lock);
  Device *d = find_locked(dev);
  if (d) d->gen = 0;
  pthread_mutex_unlock(&g_lock);
}

static void lookup_device(AudioObjectID dev, const Selection *sel, int depth, Device *out);

// No locks held. The caller is inside probe_enter().
static UInt32 fake_streams_of(const Device *p, UInt32 out, const Selection *sel, int depth) {
  if (sel->strategy != STRATEGY_FAKE || p->real_in != 0) return 0;  // never mix fake and real input
  if (!p->aggregate) {
    if (out == NO_BUFFERS || out == 0) return 0;
    return sel->target == 0 || p->dev == sel->target ? 1 : 0;
  }
  if (depth > 0) return 0;
  AudioObjectPropertyAddress a = {SEL_ACTIVE_SUBDEVICES, SCOPE_GLOBAL, 0};
  AudioObjectID subs[16];
  UInt32 size = sizeof(subs);
  if (AudioObjectGetPropertyData(p->dev, &a, 0, NULL, &size, subs) != 0) return 1;  // the spike's rule
  if (size > sizeof(subs)) size = sizeof(subs);
  UInt32 count = size / (UInt32)sizeof(AudioObjectID), n = 0;
  for (UInt32 i = 0; i < count; i++) {
    Device s;
    lookup_device(subs[i], sel, depth + 1, &s);
    n += s.fake_streams;
  }
  return n > MAX_FAKE_STREAMS ? MAX_FAKE_STREAMS : n;
}

static void lookup_device(AudioObjectID dev, const Selection *sel, int depth, Device *out) {
  uint64_t now = mach_absolute_time();
  pthread_mutex_lock(&g_lock);
  Device *d = find_locked(dev);
  int hit = d && d->gen != 0 && d->gen == sel->gen && now - d->at < g_ttl_ticks;
  if (hit) *out = *d;
  pthread_mutex_unlock(&g_lock);
  if (hit) return;

  Device p = {.dev = dev, .gen = sel->gen, .at = now};
  p.aggregate = get_u32(dev, SEL_CLASS, 0) == CLASS_AGGREGATE;
  p.real_in = config_buffers(dev, SCOPE_INPUT);
  UInt32 o = config_buffers(dev, SCOPE_OUTPUT);
  p.fake_streams = fake_streams_of(&p, o, sel, depth);
  *out = p;
  if (store_device(&p) && (p.fake_streams || (p.real_in != NO_BUFFERS && p.real_in > 0))) {
    simmic_log("device %u%s: input buffers=%u output buffers=%d -> %s %u", dev,
               p.aggregate ? " (aggregate)" : "", p.real_in, o == NO_BUFFERS ? -1 : (int)o,
               p.fake_streams ? "fake streams" : "replace buffers",
               p.fake_streams ? p.fake_streams : p.real_in);
  }
}

// The table entry for `dev`, probed at most every 250 ms and again after a
// selection change or a property set on it.
static int device_info(AudioObjectID dev, Device *out) {
  if (dev == 0 || dev == SYSTEM_OBJECT || is_fake_stream(dev)) return 0;
  refresh_selection();
  pthread_mutex_lock(&g_lock);
  Selection sel = g_sel;
  pthread_mutex_unlock(&g_lock);
  probe_enter();
  lookup_device(dev, &sel, 0, out);
  probe_exit();
  return 1;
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
        probe_enter();
        f = mono_float(nominal_rate(dev));
        probe_exit();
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
    if (out == NULL || *ioSize < need) { *err = ERR_BAD_SIZE; return 1; }
    memcpy(out, src, need);
    *ioSize = need;
    return 1;
  }

  if (a->mScope != SCOPE_INPUT) return 0;
  UInt32 sel = a->mSelector;
  if (sel != SEL_STREAM_CONFIG && sel != SEL_STREAMS && sel != SEL_STEREO && sel != SEL_LAYOUT &&
      sel != SEL_LATENCY && sel != SEL_SAFETY) {
    return 0;  // device-wide properties asked in input scope: let the HAL answer
  }
  Device d;
  if (!device_info(obj, &d) || d.fake_streams == 0) return 0;
  UInt32 k = d.fake_streams, need;
  switch (sel) {
    case SEL_STREAM_CONFIG:
      need = (UInt32)(offsetof(AudioBufferList, mBuffers) + k * sizeof(AudioBuffer));
      break;
    case SEL_STREAMS: need = 4 * k; break;
    case SEL_STEREO: need = 8; break;
    case SEL_LAYOUT:
      need = (UInt32)(offsetof(AudioChannelLayout, mChannelDescriptions) +
                      k * sizeof(AudioChannelDescription));
      break;
    default: need = 4; break;  // latency and safety offset
  }
  simmic_health_count_fake_prop_read();
  if (size_only) { *ioSize = need; return 1; }
  if (out == NULL || *ioSize < need) { *err = ERR_BAD_SIZE; return 1; }
  memset(out, 0, need);
  switch (sel) {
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
      for (UInt32 i = 0; i < k; i++) {
        l->mChannelDescriptions[i].mChannelLabel = kAudioChannelLabel_Unknown;
      }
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
  for (int i = 0; i < 4; i++) {
    if (c[i] < 32 || c[i] > 126) ok = 0;
  }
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
    const uint8_t *bytes = data;
    size_t n = 0;
    for (UInt32 i = 0; i < size / 4 && i < 8 && n < sizeof(vals); i++) {
      UInt32 val;
      memcpy(&val, bytes + (size_t)i * 4, sizeof(val));
      int m = snprintf(vals + n, sizeof(vals) - n, " %u", val);
      if (m < 0) break;
      n += (size_t)m;
    }
  }
  simmic_log("%s%s obj=%u sel=%s scope=%s elem=%u err=%d size=%u vals=[%s]", faked ? "FAKE " : "",
             what, obj, fourcc(a->mSelector, s1), fourcc(a->mScope, s2), a->mElement, (int)err,
             size, vals);
}

#pragma mark - Property hooks

// Each hook calls the real function, and logs nothing, before
// simmic_hal_start(), in every process where initialize() never ran, and
// when a HAL call of our own enters it again.
static inline int active(void) { return faking() && !in_probe(); }

static OSStatus hook_GetData(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qs,
                             const void *q, UInt32 *ioSize, void *out) {
  if (!AudioObjectGetPropertyData) return ERR_UNSPECIFIED;
  if (!active() || a == NULL) return AudioObjectGetPropertyData(obj, a, qs, q, ioSize, out);
  OSStatus e;
  if (fake_get(obj, a, ioSize, out, 0, &e)) {
    trace("get", obj, a, e, *ioSize, out, 1);
    return e;
  }
  e = AudioObjectGetPropertyData(obj, a, qs, q, ioSize, out);
  trace("get", obj, a, e, ioSize ? *ioSize : 0, out, 0);
  if (e == 0 && out && ioSize &&
      (a->mScope == SCOPE_GLOBAL || a->mScope == SCOPE_INPUT || a->mScope == SCOPE_OUTPUT)) {
    note_format(obj, a->mSelector, out, *ioSize);
  }
  return e;
}

static OSStatus hook_GetSize(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qs,
                             const void *q, UInt32 *outSize) {
  if (!AudioObjectGetPropertyDataSize) return ERR_UNSPECIFIED;
  if (!active() || a == NULL) return AudioObjectGetPropertyDataSize(obj, a, qs, q, outSize);
  OSStatus e;
  if (fake_get(obj, a, outSize, NULL, 1, &e)) {
    trace("size", obj, a, e, *outSize, NULL, 1);
    return e;
  }
  e = AudioObjectGetPropertyDataSize(obj, a, qs, q, outSize);
  trace("size", obj, a, e, outSize ? *outSize : 0, NULL, 0);
  return e;
}

static Boolean hook_Has(AudioObjectID obj, const AudioObjectPropertyAddress *a) {
  if (!AudioObjectHasProperty) return 0;
  if (!active() || a == NULL) return AudioObjectHasProperty(obj, a);
  UInt32 size = 0;
  OSStatus e;
  if (fake_get(obj, a, &size, NULL, 1, &e)) return e == 0;
  return AudioObjectHasProperty(obj, a);
}

static OSStatus hook_Settable(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                              Boolean *out) {
  if (!AudioObjectIsPropertySettable) return ERR_UNSPECIFIED;
  if (!active() || a == NULL || out == NULL) return AudioObjectIsPropertySettable(obj, a, out);
  if (fake_set(obj, a)) {
    *out = 1;
    return 0;
  }
  return AudioObjectIsPropertySettable(obj, a, out);
}

static OSStatus hook_SetData(AudioObjectID obj, const AudioObjectPropertyAddress *a, UInt32 qs,
                             const void *q, UInt32 size, const void *data) {
  if (!AudioObjectSetPropertyData) return ERR_UNSPECIFIED;
  if (!active() || a == NULL) return AudioObjectSetPropertyData(obj, a, qs, q, size, data);
  // `input_on` must follow what the client's IOProc really has. A set that
  // the HAL refuses changes nothing for the client, so it must change
  // nothing here: a wrapper that turned input off for a refused request gave
  // the recording silence until the next usage set.
  // @ref LLP 0026#ios-injector-and-ring — stream usage is committed after the setter succeeds
  int usage_set =
      a->mSelector == SEL_STREAM_USAGE && a->mScope == SCOPE_INPUT && !is_fake_stream(obj);
  Usage usage;
  int usage_ok = 0;
  if (usage_set) {
    Device d;
    UInt32 streams = device_info(obj, &d) ? d.fake_streams : 0;
    usage_ok = parse_stream_usage(data, size, streams, &usage);
  }
  if (fake_set(obj, a)) {
    // No HAL property is behind a fake input, so this hook is the setter.
    if (usage_set && !usage_ok) {
      trace("set", obj, a, ERR_BAD_SIZE, size, data, 1);
      return ERR_BAD_SIZE;
    }
    if (usage_ok) commit_stream_usage(obj, &usage);
    trace("set", obj, a, 0, size, data, 1);
    return 0;
  }
  OSStatus e = AudioObjectSetPropertyData(obj, a, qs, q, size, data);
  trace("set", obj, a, e, size, data, 0);
  if (e == 0 && usage_ok) commit_stream_usage(obj, &usage);
  if (e == 0 && a->mSelector != SEL_STREAM_USAGE) {
    invalidate_device(obj);  // the set can change its streams (an aggregate's composition)
    if (a->mSelector == SEL_NOMINAL_RATE || a->mSelector == SEL_BUFFER_FRAMES) refresh_wrap_format(obj);
  }
  return e;
}

static OSStatus hook_AddListener(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                 AudioObjectPropertyListenerProc proc, void *client) {
  if (!AudioObjectAddPropertyListener) return ERR_UNSPECIFIED;
  if (active() && is_fake_stream(obj)) return 0;
  return AudioObjectAddPropertyListener(obj, a, proc, client);
}

static OSStatus hook_RemoveListener(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                    AudioObjectPropertyListenerProc proc, void *client) {
  if (!AudioObjectRemovePropertyListener) return ERR_UNSPECIFIED;
  if (active() && is_fake_stream(obj)) return 0;
  return AudioObjectRemovePropertyListener(obj, a, proc, client);
}

#pragma mark - IOProc wrapper

#define MAX_FRAMES 8192

// AudioBufferList with room for the fake streams.
typedef struct {
  UInt32 mNumberBuffers;
  AudioBuffer mBuffers[MAX_FAKE_STREAMS];
} FakeBufferList;
_Static_assert(offsetof(FakeBufferList, mBuffers) == offsetof(AudioBufferList, mBuffers),
               "FakeBufferList must match AudioBufferList");
_Static_assert(__atomic_always_lock_free(sizeof(double), 0), "the rate must be lock-free");

typedef struct Wrap {
  struct Wrap *next;        // g_wraps; guarded by g_wrap_lock
  AudioDeviceIOProc proc;   // NULL for a block IOProc: the wrapping block calls it
  void *client;
  AudioObjectID dev;
  AudioDeviceIOProcID id;
  UInt32 fake_streams;      // 0: the device has no fake input
  _Atomic double rate;      // device rate; refreshed on a rate set and on start
  _Atomic UInt32 buffer_frames;  // for an IOProc with no output
  _Atomic int input_on;     // from kAudioDevicePropertyIOProcStreamUsage ('suse')
  _Atomic UInt32 max_frames;     // largest callback, for the log
  int started;              // audio thread only
  SimMicReader reader;
  FakeBufferList abl;
  float data[MAX_FRAMES];
} Wrap;

static UInt32 io_frames(const AudioBufferList *l, UInt32 fallback) {
  if (l == NULL || l->mNumberBuffers == 0 || l->mBuffers[0].mDataByteSize == 0) return fallback;
  UInt32 ch = l->mBuffers[0].mNumberChannels ? l->mBuffers[0].mNumberChannels : 1;
  return l->mBuffers[0].mDataByteSize / (ch * 4);
}

// Audio thread: no allocation, locks, or logging.
static void read_source(Wrap *w, UInt32 frames) {
  if (frames > atomic_load_explicit(&w->max_frames, memory_order_relaxed)) {
    atomic_store_explicit(&w->max_frames, frames, memory_order_relaxed);
  }
  simmic_source_read(&w->reader, w->data, frames,
                     atomic_load_explicit(&w->rate, memory_order_relaxed));
  if (!w->started) {
    w->started = 1;
    simmic_health_set(SIMMIC_HEALTH_INPUT_STARTED);
  }
}

static const AudioBufferList *fake_input(Wrap *w, const AudioBufferList *out) {
  UInt32 frames = io_frames(out, atomic_load_explicit(&w->buffer_frames, memory_order_relaxed));
  if (frames > MAX_FRAMES) frames = MAX_FRAMES;
  read_source(w, frames);
  w->abl.mNumberBuffers = w->fake_streams;
  for (UInt32 i = 0; i < w->fake_streams; i++) {
    w->abl.mBuffers[i].mNumberChannels = 1;
    w->abl.mBuffers[i].mDataByteSize = frames * 4;
    w->abl.mBuffers[i].mData = w->data;
  }
  return (const AudioBufferList *)&w->abl;
}

// Writes our mono signal into every channel of the real input buffers
// (Float32), or exact silence when the input stream is off.
static void replace_input(Wrap *w, const AudioBufferList *in) {
  if (in == NULL || in->mNumberBuffers == 0) return;
  UInt32 frames = 0;
  if (atomic_load_explicit(&w->input_on, memory_order_acquire)) {
    for (UInt32 b = 0; b < in->mNumberBuffers; b++) {
      if (in->mBuffers[b].mData == NULL || in->mBuffers[b].mDataByteSize == 0) continue;
      UInt32 ch = in->mBuffers[b].mNumberChannels ? in->mBuffers[b].mNumberChannels : 1;
      size_t stride = (size_t)ch * sizeof(float);
      UInt32 n = (UInt32)(in->mBuffers[b].mDataByteSize / stride);
      if (n > frames) frames = n;
    }
    if (frames > MAX_FRAMES) frames = MAX_FRAMES;
    if (frames > 0) read_source(w, frames);
  }
  for (UInt32 b = 0; b < in->mNumberBuffers; b++) {
    float *dst = in->mBuffers[b].mData;
    if (dst == NULL) continue;
    UInt32 ch = in->mBuffers[b].mNumberChannels ? in->mBuffers[b].mNumberChannels : 1;
    size_t stride = (size_t)ch * sizeof(float);
    UInt32 byte_size = in->mBuffers[b].mDataByteSize;
    UInt32 n = (UInt32)(byte_size / stride);
    for (UInt32 i = 0; i < n; i++) {
      float v = i < frames ? w->data[i] : 0.0f;
      for (UInt32 c = 0; c < ch; c++) dst[(size_t)i * ch + c] = v;
    }
    size_t rem = byte_size % stride;
    if (rem > 0) {
      memset((uint8_t *)dst + (size_t)n * stride, 0, rem);
    }
  }
}

// Real input buffers are always overwritten. Without them, a device with a
// fake input gets our buffer list while the input stream is on.
static const AudioBufferList *wrap_input(Wrap *w, const AudioBufferList *in,
                                         const AudioBufferList *out) {
  if (in && in->mNumberBuffers > 0) {
    replace_input(w, in);
    return in;
  }
  if (w->fake_streams > 0 && atomic_load_explicit(&w->input_on, memory_order_acquire)) {
    return fake_input(w, out);
  }
  return in;
}

static OSStatus wrap_proc(AudioObjectID dev, const AudioTimeStamp *now, const AudioBufferList *in,
                          const AudioTimeStamp *inTime, AudioBufferList *out,
                          const AudioTimeStamp *outTime, void *ctx) {
  Wrap *w = ctx;
  return w->proc(dev, now, wrap_input(w, in, out), inTime, out, outTime, w->client);
}

// Live IOProc wrappers, keyed by (dev, id) for 'suse' sets, format changes,
// and teardown in hook_DestroyIOProc(). Freed once AudioDeviceDestroyIOProcID
// returns 0. A list through the wrappers themselves, which the create hooks
// allocate on the control path, so there is no table that can fill. A fixed
// table had to drop a live wrapper for the 65th IOProc: that wrapper then
// missed every rate, stream-usage, and stop update, and was never freed.
// @ref LLP 0026#ios-injector-and-ring — every live IOProc wrapper stays tracked
static pthread_mutex_t g_wrap_lock = PTHREAD_MUTEX_INITIALIZER;  // memory only
static Wrap *g_wraps;

static void register_wrap(Wrap *w) {
  pthread_mutex_lock(&g_wrap_lock);
  w->next = g_wraps;
  g_wraps = w;
  pthread_mutex_unlock(&g_wrap_lock);
  simmic_health_set(SIMMIC_HEALTH_IOPROC_WRAPPED);
  simmic_health_count_ioproc_wrap();
}

static void refresh_wrap_format(AudioObjectID dev) {
  probe_enter();
  double rate = nominal_rate(dev);
  UInt32 frames = buffer_frames(dev);
  probe_exit();
  pthread_mutex_lock(&g_wrap_lock);
  for (Wrap *w = g_wraps; w != NULL; w = w->next) {
    if (w->dev != dev) continue;
    atomic_store(&w->rate, rate);
    atomic_store(&w->buffer_frames, frames);
  }
  pthread_mutex_unlock(&g_wrap_lock);
}

// The rate or buffer size the client read: keeps a wrap current when the
// HAL applied a change after our own read (rate sets are asynchronous).
static void note_format(AudioObjectID dev, UInt32 sel, const void *data, UInt32 size) {
  double rate = 0;
  UInt32 frames = 0;
  if (sel == SEL_NOMINAL_RATE && size == sizeof(Float64)) {
    Float64 v;
    memcpy(&v, data, sizeof(v));
    if (!isfinite(v) || v <= 0.0) return;
    rate = v;
  } else if (sel == SEL_BUFFER_FRAMES && size == sizeof(UInt32)) {
    memcpy(&frames, data, sizeof(frames));
    if (frames == 0) return;
  } else {
    return;
  }
  pthread_mutex_lock(&g_wrap_lock);
  for (Wrap *w = g_wraps; w != NULL; w = w->next) {
    if (w->dev != dev) continue;
    if (rate > 0) atomic_store(&w->rate, rate);
    if (frames > 0) atomic_store(&w->buffer_frames, frames);
  }
  pthread_mutex_unlock(&g_wrap_lock);
}

// AudioHardwareIOProcStreamUsage (macOS AudioHardware.h).
typedef struct {
  void *mIOProc;
  UInt32 mNumberStreams;
  UInt32 mStreamIsOn[1];
} StreamUsage;
#define USAGE_HEADER ((UInt32)offsetof(StreamUsage, mStreamIsOn))

// The host HAL checks the payload size against the device's own input stream
// count and reads exactly that many entries; it ignores mNumberStreams
// [observed: host HAL probes on 1-stream devices and a 2-stream aggregate,
// macOS 27.2, 2026-12-14]. `device_streams` is that count when this hook
// knows it (a fake input): then a payload too small for it is refused, as the
// HAL refuses it, and exactly that many entries are read. With 0 (a real
// input, where the HAL decides and this runs only after it returned 0), the
// list is read up to mNumberStreams or its last whole entry.
static int parse_stream_usage(const void *data, UInt32 size, UInt32 device_streams, Usage *out) {
  if (data == NULL || size < USAGE_HEADER) return 0;
  const char *p = data;
  UInt32 n;
  memcpy(&out->id, p + offsetof(StreamUsage, mIOProc), sizeof(out->id));
  memcpy(&n, p + offsetof(StreamUsage, mNumberStreams), sizeof(n));
  UInt32 present = (size - USAGE_HEADER) / 4;
  if (device_streams > 0) {
    if (present < device_streams) return 0;
    n = device_streams;
  } else if (n > present) {
    n = present;
  }
  out->any = 0;
  for (UInt32 i = 0; i < n; i++) {
    UInt32 on;
    memcpy(&on, p + USAGE_HEADER + 4 * i, sizeof(on));
    out->any |= on != 0;
  }
  return 1;
}

// Only for a usage that is in effect: the real setter returned 0, or the
// device's input is fake and hook_SetData() is the setter.
static void commit_stream_usage(AudioObjectID dev, const Usage *u) {
  void *id = u->id;
  int any = u->any;
  int matched = 0;
  UInt32 frames = 0;
  double rate = 0;
  pthread_mutex_lock(&g_wrap_lock);
  for (Wrap *w = g_wraps; w != NULL; w = w->next) {
    if (w->dev != dev || (void *)w->id != id) continue;
    // A live mic does not replay old sound: drop ring data when input starts.
    if (any && !atomic_load(&w->input_on)) simmic_reader_resync(&w->reader);
    atomic_store(&w->input_on, any);
    frames = atomic_load(&w->max_frames);
    rate = atomic_load(&w->rate);
    matched++;
  }
  pthread_mutex_unlock(&g_wrap_lock);
  if (matched) {
    simmic_log("input stream %s on device %u (largest callback so far: %u frames at %.0f Hz)",
               any ? "on" : "off", dev, frames, rate);
  }
}

// Every IOProc gets a wrapper while faking, so real input is always
// overwritten. *refuse is set when no wrapper could be made for a device
// that has (or may have) real input: the IOProc is then refused rather than
// let the host microphone through.
static Wrap *new_wrap(AudioObjectID dev, int *refuse) {
  *refuse = 0;
  invalidate_device(dev);  // decide on a live probe, never a cached one
  Device d;
  if (!device_info(dev, &d)) return NULL;
  Wrap *w = calloc(1, sizeof(Wrap));
  if (w == NULL) {
    *refuse = d.real_in != 0;
    return NULL;
  }
  probe_enter();
  double rate = nominal_rate(dev);
  UInt32 frames = buffer_frames(dev);
  probe_exit();
  w->dev = dev;
  w->fake_streams = d.fake_streams;
  atomic_init(&w->rate, rate);
  atomic_init(&w->buffer_frames, frames);
  atomic_init(&w->input_on, 1);  // until the client says otherwise
  simmic_log("IOProc on device %u: %u fake streams, %d real input buffers, %.0f Hz, %u frames", dev,
             d.fake_streams, d.real_in == NO_BUFFERS ? -1 : (int)d.real_in, rate, frames);
  return w;
}

static OSStatus hook_CreateIOProc(AudioObjectID dev, AudioDeviceIOProc proc, void *client,
                                  AudioDeviceIOProcID *outID) {
  if (!AudioDeviceCreateIOProcID || fail_closed()) return ERR_UNSPECIFIED;
  if (!active() || proc == NULL || outID == NULL) {
    return AudioDeviceCreateIOProcID(dev, proc, client, outID);
  }
  int refuse;
  Wrap *w = new_wrap(dev, &refuse);
  if (refuse) return ERR_UNSPECIFIED;
  if (w == NULL) return AudioDeviceCreateIOProcID(dev, proc, client, outID);
  w->proc = proc;
  w->client = client;
  OSStatus e = AudioDeviceCreateIOProcID(dev, wrap_proc, w, outID);
  if (e == 0) {
    w->id = *outID;
    register_wrap(w);
  } else {
    free(w);
  }
  simmic_log("createIOProc dev=%u err=%d", dev, (int)e);
  return e;
}

static OSStatus hook_CreateIOProcBlock(AudioDeviceIOProcID *outID, AudioObjectID dev,
                                       dispatch_queue_t q, AudioDeviceIOBlock block) {
  if (!AudioDeviceCreateIOProcIDWithBlock || fail_closed()) return ERR_UNSPECIFIED;
  if (!active() || block == NULL || outID == NULL) {
    return AudioDeviceCreateIOProcIDWithBlock(outID, dev, q, block);
  }
  int refuse;
  Wrap *w = new_wrap(dev, &refuse);
  if (refuse) return ERR_UNSPECIFIED;
  if (w == NULL) return AudioDeviceCreateIOProcIDWithBlock(outID, dev, q, block);
  // The HAL copies `wrapped`, and that copy retains `block`.
  AudioDeviceIOBlock wrapped = ^(const AudioTimeStamp *now, const AudioBufferList *in,
                                 const AudioTimeStamp *inTime, AudioBufferList *out,
                                 const AudioTimeStamp *outTime) {
    block(now, wrap_input(w, in, out), inTime, out, outTime);
  };
  OSStatus e = AudioDeviceCreateIOProcIDWithBlock(outID, dev, q, wrapped);
  if (e == 0) {
    w->id = *outID;
    register_wrap(w);
  } else {
    free(w);
  }
  simmic_log("createIOProcBlock dev=%u err=%d", dev, (int)e);
  return e;
}

static OSStatus hook_DestroyIOProc(AudioObjectID dev, AudioDeviceIOProcID id) {
  if (!AudioDeviceDestroyIOProcID) return ERR_UNSPECIFIED;
  OSStatus e = AudioDeviceDestroyIOProcID(dev, id);
  if (!active() || e != 0) return e;
  Wrap *destroyed = NULL;
  if (id != NULL) {
    pthread_mutex_lock(&g_wrap_lock);
    for (Wrap **link = &g_wraps; *link != NULL; link = &(*link)->next) {
      Wrap *w = *link;
      if (w->dev == dev && w->id == id) {
        *link = w->next;
        destroyed = w;
        break;
      }
    }
    pthread_mutex_unlock(&g_wrap_lock);
  }
  // CoreAudio guarantees the IOProc is stopped and no callback is running or
  // will ever run again once AudioDeviceDestroyIOProcID returns 0. For block
  // IOProcs, the wrapping block captures only the raw C pointer `Wrap *w` and
  // dereferences it only inside the callback (releasing the block never
  // touches `w`), so freeing `w` here is safe for both IOProc kinds.
  free(destroyed);
  simmic_log("destroyIOProc dev=%u err=%d%s", dev, (int)e, destroyed ? " (freed)" : "");
  return e;
}

static OSStatus hook_DevStart(AudioObjectID dev, AudioDeviceIOProcID id) {
  if (!AudioDeviceStart) return ERR_UNSPECIFIED;
  if (!active()) return AudioDeviceStart(dev, id);
  refresh_wrap_format(dev);
  OSStatus e = AudioDeviceStart(dev, id);
  simmic_log("deviceStart dev=%u err=%d", dev, (int)e);
  return e;
}

static OSStatus hook_DevStop(AudioObjectID dev, AudioDeviceIOProcID id) {
  if (!AudioDeviceStop) return ERR_UNSPECIFIED;
  if (!active()) return AudioDeviceStop(dev, id);
  OSStatus e = AudioDeviceStop(dev, id);
  UInt32 frames = 0;
  double rate = 0;
  pthread_mutex_lock(&g_wrap_lock);
  for (Wrap *w = g_wraps; w != NULL; w = w->next) {
    if (w->dev != dev) continue;
    // Only the IOProc that stopped starts again without old ring data. A NULL
    // id stops the hardware for a timing client (it balances
    // AudioDeviceStart(dev, NULL)) and stops no IOProc, so a recording on
    // this device must keep its position.
    // @ref LLP 0026#ios-injector-and-ring — AudioDeviceStop resyncs only the IOProc it names
    if (e == 0 && id != NULL && w->id == id) simmic_reader_resync(&w->reader);
    UInt32 f = atomic_load(&w->max_frames);
    if (f >= frames) {
      frames = f;
      rate = atomic_load(&w->rate);
    }
  }
  pthread_mutex_unlock(&g_wrap_lock);
  simmic_log("deviceStop dev=%u err=%d largest callback=%u frames at %.0f Hz", dev, (int)e, frames,
             rate);
  return e;
}

#pragma mark - Start

void simmic_hal_start(void) {
  if (!AudioObjectGetPropertyData || !AudioObjectGetPropertyDataSize || !AudioObjectHasProperty ||
      !AudioObjectIsPropertySettable || !AudioObjectSetPropertyData ||
      !AudioObjectAddPropertyListener || !AudioObjectRemovePropertyListener ||
      !AudioDeviceCreateIOProcID || !AudioDeviceCreateIOProcIDWithBlock ||
      !AudioDeviceDestroyIOProcID || !AudioDeviceStart || !AudioDeviceStop) {
    atomic_store_explicit(&g_fail_closed, 1, memory_order_release);
    simmic_health_set(SIMMIC_HEALTH_MISSING_SYMBOL);
    simmic_log("CoreAudio HAL functions missing: failing closed");
    return;
  }
  if (pthread_key_create(&g_probe_key, NULL) != 0) {
    atomic_store_explicit(&g_fail_closed, 1, memory_order_release);
    simmic_log("no thread-specific key: failing closed");
    return;
  }
  simmic_health_set(SIMMIC_HEALTH_HOOKS_BOUND);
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
  g_ttl_ticks = 250000000ull * tb.denom / tb.numer;    // 250 ms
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
// needed. It applies them in every process that loads the image, also when
// initialize() never runs (daemons, apps out of scope).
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
    INTERPOSE(hook_DestroyIOProc, AudioDeviceDestroyIOProcID),
    INTERPOSE(hook_DevStart, AudioDeviceStart),
    INTERPOSE(hook_DevStop, AudioDeviceStop),
};
