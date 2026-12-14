// Host tests for the IOProc hooks in simmic-hal.c, with a fake HAL in place of
// CoreAudio. They call the hooks as dyld would after interposing, and check
// what a client can see: results, and the state of each IOProc's wrapper.
// tests/run.sh compiles and runs it. Each scenario runs in its own process.

#include "simmic-hal.c"

#if defined(__has_feature) && __has_feature(address_sanitizer)
#include <sanitizer/asan_interface.h>
#define FREED(p) (__asan_address_is_poisoned(p) != 0)
#else
#define FREED(p) 1
#endif

static int g_failed;
#define CHECK(cond, ...)                                  \
  do {                                                    \
    if (!(cond)) {                                        \
      fprintf(stderr, "FAIL %s:%d: ", __FILE__, __LINE__); \
      fprintf(stderr, __VA_ARGS__);                       \
      fputc('\n', stderr);                                \
      g_failed = 1;                                       \
    }                                                     \
  } while (0)

#pragma mark - The rest of the injector

void simmic_log(const char *fmt, ...) { (void)fmt; }
void simmic_source_init(void) {}
void simmic_source_read(SimMicReader *r, float *out, uint32_t frames, double rate) {
  (void)r;
  (void)rate;
  memset(out, 0, frames * sizeof(float));
}
void simmic_reader_resync(SimMicReader *r) { atomic_store(&r->resync, 1); }
void simmic_health_set(uint32_t flags) { (void)flags; }
void simmic_health_count_fake_prop_read(void) {}
void simmic_health_count_ioproc_wrap(void) {}
uint32_t simmic_get_hook_health(void) { return 0; }

#pragma mark - Fake HAL

// The host has no default input device (like EAS), so the strategy is "fake".
#define DEV_REAL 10u  // input and output: the wrapper replaces its input buffers
#define DEV_FAKE 20u  // output only: gets one fake input stream
#define ERR_REFUSED ((OSStatus)FOURCC('n', 'o', 'p', 'e'))

static OSStatus g_set_result;   // what the real setter returns
static int g_set_calls;
static OSStatus g_stop_result;  // what the real AudioDeviceStop returns
static uintptr_t g_next_id = 0x1000;
static Wrap *g_last_wrap;       // the wrapper that the create hook gave the HAL

static UInt32 fake_buffers(AudioObjectID obj, UInt32 scope) {
  if (obj == DEV_REAL) return 1;
  if (obj == DEV_FAKE) return scope == SCOPE_OUTPUT ? 1 : 0;
  return NO_BUFFERS;
}

OSStatus AudioObjectGetPropertyDataSize(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                        UInt32 qs, const void *q, UInt32 *size) {
  (void)qs;
  (void)q;
  UInt32 n = fake_buffers(obj, a->mScope);
  if (a->mSelector != SEL_STREAM_CONFIG || n == NO_BUFFERS) return ERR_UNKNOWN_PROPERTY;
  *size = (UInt32)(offsetof(AudioBufferList, mBuffers) + n * sizeof(AudioBuffer));
  return 0;
}

OSStatus AudioObjectGetPropertyData(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                    UInt32 qs, const void *q, UInt32 *size, void *out) {
  (void)qs;
  (void)q;
  UInt32 n = fake_buffers(obj, a->mScope == SCOPE_GLOBAL ? SCOPE_OUTPUT : a->mScope);
  if (a->mSelector == SEL_DEFAULT_INPUT && obj == SYSTEM_OBJECT) {
    *(UInt32 *)out = 0;
    *size = sizeof(UInt32);
    return 0;
  }
  if (n == NO_BUFFERS) return ERR_UNKNOWN_PROPERTY;
  switch (a->mSelector) {
    case SEL_STREAM_CONFIG: {
      AudioBufferList *abl = out;
      memset(abl, 0, *size);
      abl->mNumberBuffers = n;
      for (UInt32 i = 0; i < n; i++) abl->mBuffers[i].mNumberChannels = 1;
      return 0;
    }
    case SEL_NOMINAL_RATE:
      *(Float64 *)out = 48000.0;
      *size = sizeof(Float64);
      return 0;
    case SEL_BUFFER_FRAMES:
      *(UInt32 *)out = 512;
      *size = sizeof(UInt32);
      return 0;
    case SEL_CLASS:
      *(UInt32 *)out = FOURCC('a', 'd', 'e', 'v');
      *size = sizeof(UInt32);
      return 0;
    default:
      return ERR_UNKNOWN_PROPERTY;
  }
}

Boolean AudioObjectHasProperty(AudioObjectID obj, const AudioObjectPropertyAddress *a) {
  (void)obj;
  (void)a;
  return 0;
}

OSStatus AudioObjectIsPropertySettable(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                       Boolean *out) {
  (void)obj;
  (void)a;
  *out = 0;
  return 0;
}

OSStatus AudioObjectSetPropertyData(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                    UInt32 qs, const void *q, UInt32 size, const void *data) {
  (void)obj;
  (void)a;
  (void)qs;
  (void)q;
  (void)size;
  (void)data;
  g_set_calls++;
  return g_set_result;
}

OSStatus AudioObjectAddPropertyListener(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                        AudioObjectPropertyListenerProc proc, void *client) {
  (void)obj;
  (void)a;
  (void)proc;
  (void)client;
  return 0;
}

OSStatus AudioObjectRemovePropertyListener(AudioObjectID obj, const AudioObjectPropertyAddress *a,
                                           AudioObjectPropertyListenerProc proc, void *client) {
  (void)obj;
  (void)a;
  (void)proc;
  (void)client;
  return 0;
}

OSStatus AudioDeviceCreateIOProcID(AudioObjectID dev, AudioDeviceIOProc proc, void *client,
                                   AudioDeviceIOProcID *outID) {
  (void)dev;
  (void)proc;
  g_last_wrap = client;
  *outID = (AudioDeviceIOProcID)(g_next_id++);
  return 0;
}

OSStatus AudioDeviceCreateIOProcIDWithBlock(AudioDeviceIOProcID *outID, AudioObjectID dev,
                                            dispatch_queue_t q, AudioDeviceIOBlock block) {
  (void)outID;
  (void)dev;
  (void)q;
  (void)block;
  return ERR_UNSPECIFIED;
}

OSStatus AudioDeviceDestroyIOProcID(AudioObjectID dev, AudioDeviceIOProcID id) {
  (void)dev;
  (void)id;
  return 0;
}

OSStatus AudioDeviceStart(AudioObjectID dev, AudioDeviceIOProcID id) {
  (void)dev;
  (void)id;
  return 0;
}

OSStatus AudioDeviceStop(AudioObjectID dev, AudioDeviceIOProcID id) {
  (void)dev;
  (void)id;
  return g_stop_result;
}

#pragma mark - Client

static OSStatus client_proc(AudioObjectID dev, const AudioTimeStamp *now, const AudioBufferList *in,
                            const AudioTimeStamp *inTime, AudioBufferList *out,
                            const AudioTimeStamp *outTime, void *ctx) {
  (void)dev;
  (void)now;
  (void)in;
  (void)inTime;
  (void)out;
  (void)outTime;
  (void)ctx;
  return 0;
}

typedef struct {
  AudioDeviceIOProcID id;
  Wrap *wrap;
} IOProc;

static IOProc create_ioproc(AudioObjectID dev) {
  IOProc p = {0};
  g_last_wrap = NULL;
  OSStatus e = hook_CreateIOProc(dev, client_proc, NULL, &p.id);
  p.wrap = g_last_wrap;
  CHECK(e == 0 && p.wrap != NULL, "IOProc on device %u is wrapped (err %d)", dev, (int)e);
  if (p.wrap == NULL) exit(1);
  return p;
}

static int input_on(IOProc p) { return atomic_load(&p.wrap->input_on); }
static int resync(IOProc p) { return atomic_load(&p.wrap->reader.resync); }
static void clear_resync(IOProc p) { atomic_store(&p.wrap->reader.resync, 0); }

// kAudioDevicePropertyIOProcStreamUsage with two entries. `streams` is the
// count that the payload states, and `entries` is how many it really has.
static OSStatus set_usage(AudioObjectID dev, AudioDeviceIOProcID id, UInt32 streams, UInt32 entries,
                          UInt32 on) {
  struct {
    void *mIOProc;
    UInt32 mNumberStreams;
    UInt32 mStreamIsOn[2];
  } usage = {(void *)id, streams, {on, on}};
  AudioObjectPropertyAddress a = {SEL_STREAM_USAGE, SCOPE_INPUT, 0};
  return hook_SetData(dev, &a, 0, NULL, USAGE_HEADER + 4 * entries, &usage);
}

#pragma mark - Scenarios

// AudioDeviceStop(dev, NULL) stops the hardware for a timing client. It must
// not make a recording IOProc on the device drop its ring position.
static void device_stop(void) {
  IOProc a = create_ioproc(DEV_REAL), b = create_ioproc(DEV_REAL), other = create_ioproc(DEV_FAKE);
  CHECK(hook_DevStop(DEV_REAL, NULL) == 0, "stop with a NULL IOProc");
  CHECK(!resync(a) && !resync(b) && !resync(other), "a NULL IOProc resyncs no recording");
  g_stop_result = ERR_REFUSED;
  CHECK(hook_DevStop(DEV_REAL, a.id) == ERR_REFUSED, "a refused stop returns the error");
  CHECK(!resync(a), "a refused stop resyncs nothing");
  g_stop_result = 0;
  CHECK(hook_DevStop(DEV_REAL, a.id) == 0, "stop one IOProc");
  CHECK(resync(a), "the stopped IOProc resyncs");
  CHECK(!resync(b) && !resync(other), "the other IOProcs keep their position");
}

// The real HAL refuses a stream-usage set: the client's streams did not
// change, so the wrapper's `input_on` must not change.
static void usage_refused(void) {
  IOProc p = create_ioproc(DEV_REAL);
  CHECK(input_on(p) == 1, "input starts on");
  g_set_result = ERR_REFUSED;
  CHECK(set_usage(DEV_REAL, p.id, 1, 1, 0) == ERR_REFUSED, "a refused set returns the error");
  CHECK(input_on(p) == 1, "a refused disable keeps input on");
  g_set_result = 0;
  CHECK(set_usage(DEV_REAL, p.id, 1, 1, 0) == 0, "disable");
  CHECK(input_on(p) == 0, "an accepted disable turns input off");
  g_set_result = ERR_REFUSED;
  CHECK(set_usage(DEV_REAL, p.id, 1, 1, 1) == ERR_REFUSED, "a refused enable returns the error");
  CHECK(input_on(p) == 0 && !resync(p), "a refused enable keeps input off");
  g_set_result = 0;
  CHECK(set_usage(DEV_REAL, p.id, 1, 1, 1) == 0, "enable");
  CHECK(input_on(p) == 1 && resync(p), "an accepted enable turns input on and drops old data");
  CHECK(g_set_calls == 4, "every set went to the real setter (%d)", g_set_calls);
}

// A payload that states more streams than it has. On a fake input the hook is
// the setter, so it must refuse the payload and keep the state.
static void usage_malformed(void) {
  IOProc fake = create_ioproc(DEV_FAKE);
  CHECK(fake.wrap->fake_streams == 1, "the output-only device has a fake input");
  // The HAL sizes the list by the device's stream count (1 here), not by
  // mNumberStreams: a list that covers the device is applied even when its
  // count says more, and a list too small for the device is a size error.
  CHECK(set_usage(DEV_FAKE, fake.id, 2, 1, 0) == 0, "a list that covers the device is accepted");
  CHECK(input_on(fake) == 0, "it is applied from the device's entries");
  CHECK(set_usage(DEV_FAKE, fake.id, 2, 1, 1) == 0 && input_on(fake) == 1, "on again");
  clear_resync(fake);
  CHECK(set_usage(DEV_FAKE, fake.id, 1, 0, 0) == ERR_BAD_SIZE,
        "a list with no entry for the device's stream is a size error");
  CHECK(input_on(fake) == 1, "a list too small for the device changes nothing");
  AudioObjectPropertyAddress a = {SEL_STREAM_USAGE, SCOPE_INPUT, 0};
  void *id = (void *)fake.id;
  CHECK(hook_SetData(DEV_FAKE, &a, 0, NULL, sizeof(id), &id) == ERR_BAD_SIZE,
        "a payload with no stream count is a size error");
  CHECK(input_on(fake) == 1, "a payload with no stream count changes nothing");
  CHECK(set_usage(DEV_FAKE, fake.id, 2, 2, 0) == 0, "a complete list is accepted");
  CHECK(input_on(fake) == 0, "a complete list is committed");
  CHECK(set_usage(DEV_FAKE, fake.id, 0, 0, 0) == ERR_BAD_SIZE && input_on(fake) == 0,
        "a list with no entries is too small for the device");
  CHECK(set_usage(DEV_FAKE, fake.id, 1, 2, 1) == 0, "bytes after the list are allowed");
  CHECK(input_on(fake) == 1 && resync(fake), "input on again, without old data");
  CHECK(g_set_calls == 0, "a fake input never reaches the real setter (%d)", g_set_calls);

  // On a real input the HAL decides. A short list that the HAL applies is
  // applied here too, so input_on follows the HAL.
  IOProc real = create_ioproc(DEV_REAL);
  CHECK(set_usage(DEV_REAL, real.id, 2, 1, 0) == 0, "the real setter's result is returned");
  CHECK(g_set_calls == 1, "a short list goes to the real setter");
  CHECK(input_on(real) == 0, "a short list that the HAL applied is committed");
}

// More live IOProcs than the old 64-entry table had. Every wrapper must stay
// tracked: the first one still gets its stream usage, and all are freed.
#define MANY 70
static void many_ioprocs(void) {
  static IOProc procs[MANY];
  for (int i = 0; i < MANY; i++) procs[i] = create_ioproc(DEV_REAL);
  for (int i = 0; i < MANY; i++) {
    CHECK(set_usage(DEV_REAL, procs[i].id, 1, 1, 0) == 0, "disable IOProc %d", i);
    CHECK(input_on(procs[i]) == 0, "IOProc %d of %d is still tracked", i, MANY);
  }
  CHECK(hook_DevStop(DEV_REAL, procs[0].id) == 0 && resync(procs[0]), "IOProc 0 gets its stop");
  clear_resync(procs[0]);
  for (int i = 0; i < MANY; i++) {
    CHECK(hook_DestroyIOProc(DEV_REAL, procs[i].id) == 0, "destroy IOProc %d", i);
    CHECK(FREED(procs[i].wrap), "the wrapper of IOProc %d is freed", i);
  }
  IOProc again = create_ioproc(DEV_REAL);
  CHECK(set_usage(DEV_REAL, again.id, 1, 1, 0) == 0 && input_on(again) == 0,
        "a new IOProc is tracked after the others are gone");
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  const char *name = argv[1];
  simmic_hal_start();
  CHECK(faking(), "the hooks are on");
  if (strcmp(name, "device-stop") == 0) {
    device_stop();
  } else if (strcmp(name, "usage-refused") == 0) {
    usage_refused();
  } else if (strcmp(name, "usage-malformed") == 0) {
    usage_malformed();
  } else if (strcmp(name, "many-ioprocs") == 0) {
    many_ioprocs();
  } else {
    fprintf(stderr, "unknown scenario %s\n", name);
    return 2;
  }
  return g_failed;
}
