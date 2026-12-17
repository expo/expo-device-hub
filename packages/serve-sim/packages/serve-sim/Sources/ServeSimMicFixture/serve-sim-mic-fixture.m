// Test app for iOS Simulator microphone input. It records with one audio API,
// chosen by launch arguments, and reports what the app received: the audio
// session state, any error, and the RMS level and main frequency of the
// recording.
//
//   -mode recorder|engine|remoteio|vpio|queue
//                       API to record with (default recorder):
//                       AVAudioRecorder, AVAudioEngine, the RemoteIO unit, the
//                       VoiceProcessingIO unit, or an input AudioQueue
//   -format pcm|aac     recorder mode only (default pcm). aac records 2-channel
//                       128 kbps AAC at AVAudioQualityMax, the settings of
//                       expo-audio's RecordingPresets.HIGH_QUALITY on iOS
//   -rate <Hz>          preferred sample rate (default 48000)
//   -seconds <s>        length of each recording (default 2)
//   -repeat <n>         record n times in a row (default 1)
//   -delay <ms>         wait after audio session setup, before the first
//                       recording (default 0)
//   -override-at <s>    route change: override the output port s seconds into
//                       run 1, and restore it 2 s later
//   -clear-results 1    empty Documents/results.tsv at launch
//   -exit 1             exit after the last recording (default 0)
//
// A number that is missing, not positive or out of range uses its default.
//
// Each report is one line on stdout and in Documents/results.tsv: "MICFIX", a
// record type, then tab-separated fields. A field never holds a tab or a line
// break. results.tsv is append-only unless -clear-results 1 is given, so the
// start, done and health lines carry the process ID to tell launches apart.
//
//   MICFIX start  <mode> pid=<pid> run=<n> rate=<Hz> seconds=<s> t=<t>
//   MICFIX result <mode> status=ok fileRate=<Hz> frames=<N> seconds=<s>
//                        wantSeconds=<s> rmsDb=<dB> peakHz=<Hz>
//                        channels=<C> channelRmsDb=<dB,...> channelPeakHz=<Hz,...>
//                        startNs=<ns> stopNs=<ns> file=<name>
//   MICFIX result <mode> status=<failure> [step=<step>] [error=<error>]
//                        [startNs=<ns> stopNs=<ns>]
//                        (an unknown mode gives status=unknown-mode and no start line)
//   MICFIX health present=<0|1> flags=0x<hex> pid=<pid> when=<after-setup|after-recording>
//   MICFIX input  <mode> pid=<pid> frames=<N> afterMs=<ms>
//                        (remoteio, vpio and queue only: written during the recording,
//                        when the app has its first frames)
//   MICFIX done   <mode> pid=<pid>
//
// The permission, session, setup, event, io and engine lines are diagnostics.
// The recording itself is Documents/<mode>-<n>.caf, or .m4a for -format aac.

#import <AVFoundation/AVFoundation.h>
#import <Accelerate/Accelerate.h>
#import <AudioToolbox/AudioToolbox.h>
#import <UIKit/UIKit.h>
#import <dlfcn.h>
#import <stdatomic.h>
#import <time.h>
#import <unistd.h>

static uint64_t NowNs(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW); }

#pragma mark - Output

static NSString *DocPath(NSString *name) {
  NSString *dir = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES)
                      .firstObject;
  return [dir stringByAppendingPathComponent:name];
}

// Makes a value safe to use as one field of a report line.
static NSString *Field(id value) {
  if (value == nil) return @"-";
  NSString *s = [value description];
  for (NSString *separator in @[ @"\t", @"\r", @"\n" ]) {
    s = [s stringByReplacingOccurrencesOfString:separator withString:@" "];
  }
  return s;
}

// Reports come from the recording thread, the audio session's notification
// threads and the main thread. The lock keeps each line whole.
static NSLock *ReportLock(void) {
  static NSLock *lock;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    lock = [[NSLock alloc] init];
  });
  return lock;
}

static void Report(NSString *fmt, ...) NS_FORMAT_FUNCTION(1, 2);
static void Report(NSString *fmt, ...) {
  @autoreleasepool {
    va_list ap;
    va_start(ap, fmt);
    NSString *body = [[NSString alloc] initWithFormat:fmt arguments:ap];
    va_end(ap);
    NSString *line = [NSString stringWithFormat:@"MICFIX\t%@\n", body];
    NSLock *lock = ReportLock();
    [lock lock];
    fputs(line.UTF8String, stdout);
    fflush(stdout);
    FILE *f = fopen(DocPath(@"results.tsv").fileSystemRepresentation, "a");
    if (f != NULL) {
      fputs(line.UTF8String, f);
      fclose(f);
    }
    [lock unlock];
  }
}

// Ends the process from the recording thread. Each report is flushed when it
// is written, so _exit loses nothing, and it does not run the exit handlers
// that could race with the main thread and the audio threads. The lock is
// held, and never released, so no line is cut short.
static void ExitNow(void) __attribute__((noreturn));
static void ExitNow(void) {
  [ReportLock() lock];
  _exit(0);
}

static NSString *Arg(NSString *name, NSString *fallback) {
  NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
  NSUInteger i = [args indexOfObject:name];
  if (i == NSNotFound || i + 1 >= args.count) return fallback;
  return args[i + 1];
}

static BOOL ArgIsOne(NSString *name) { return [Arg(name, @"0") isEqualToString:@"1"]; }

// A number in (0, max]. Anything else gives the fallback.
static double ArgNumber(NSString *name, double fallback, double max) {
  double v = Arg(name, @"").doubleValue;
  return isfinite(v) && v > 0 && v <= max ? v : fallback;
}

static NSString *ErrStr(NSError *e) {
  if (e == nil) return @"-";
  return Field([NSString
      stringWithFormat:@"%@/%ld(%@)", e.domain, (long)e.code, e.localizedDescription]);
}

// An OSStatus as its number and, when it has one, its four-character code.
static NSString *OSStr(OSStatus s) {
  uint32_t be = CFSwapInt32HostToBig((uint32_t)s);
  char c[5] = {0};
  memcpy(c, &be, 4);
  BOOL printable = YES;
  for (int i = 0; i < 4; i++) {
    if (c[i] < 32 || c[i] > 126) printable = NO;
  }
  return printable ? [NSString stringWithFormat:@"%d'%s'", (int)s, c]
                   : [NSString stringWithFormat:@"%d", (int)s];
}

static void ReportSession(NSString *when) {
  AVAudioSession *s = AVAudioSession.sharedInstance;
  NSMutableArray<NSString *> *avail = [NSMutableArray array];
  for (AVAudioSessionPortDescription *p in s.availableInputs) {
    [avail addObject:[NSString stringWithFormat:@"%@:%@", p.portType, p.portName]];
  }
  NSMutableArray<NSString *> *routeIn = [NSMutableArray array];
  for (AVAudioSessionPortDescription *p in s.currentRoute.inputs) {
    [routeIn addObject:[NSString stringWithFormat:@"%@:%@", p.portType, p.portName]];
  }
  Report(@"session\t%@\tinputAvailable=%d\tavailableInputs=[%@]\trouteInputs=[%@]\tsampleRate=%.0f"
         @"\tinputChannels=%ld\tcategory=%@",
         when, s.isInputAvailable, Field([avail componentsJoinedByString:@","]),
         Field([routeIn componentsJoinedByString:@","]), s.sampleRate,
         (long)s.inputNumberOfChannels, Field(s.category));
}

#pragma mark - Hook health

// SimMicInjector exports simmic_get_hook_health when it is loaded into this
// process. The lookup at run time means the fixture does not link against the
// injector: without it, the line says present=0. The injector defines the
// meaning of the flags; the fixture only prints them.
typedef uint32_t (*HookHealthFn)(void);

static void ReportHealth(NSString *when) {
  HookHealthFn health = (HookHealthFn)dlsym(RTLD_DEFAULT, "simmic_get_hook_health");
  Report(@"health\tpresent=%d\tflags=0x%x\tpid=%d\twhen=%@", health != NULL,
         health != NULL ? health() : 0u, getpid(), when);
}

#pragma mark - Record permission

// AVAudioSession's record permission API is deprecated from iOS 17, where
// AVAudioApplication replaces it. The fixture's deployment target is iOS 15.

static NSString *RecordPermissionName(void) {
  if (@available(iOS 17.0, *)) {
    switch (AVAudioApplication.sharedInstance.recordPermission) {
      case AVAudioApplicationRecordPermissionUndetermined: return @"undetermined";
      case AVAudioApplicationRecordPermissionDenied: return @"denied";
      case AVAudioApplicationRecordPermissionGranted: return @"granted";
      default: return @"unknown";  // a value from a later SDK
    }
  }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  switch (AVAudioSession.sharedInstance.recordPermission) {
    case AVAudioSessionRecordPermissionUndetermined: return @"undetermined";
    case AVAudioSessionRecordPermissionDenied: return @"denied";
    case AVAudioSessionRecordPermissionGranted: return @"granted";
    default: return @"unknown";
  }
#pragma clang diagnostic pop
}

static void RequestRecordPermission(void (^done)(BOOL granted)) {
  if (@available(iOS 17.0, *)) {
    [AVAudioApplication requestRecordPermissionWithCompletionHandler:done];
    return;
  }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  [AVAudioSession.sharedInstance requestRecordPermission:done];
#pragma clang diagnostic pop
}

#pragma mark - Events

// Seconds since launch, so event lines can be matched to the recording timeline.
static CFAbsoluteTime gT0;
static double T(void) { return CFAbsoluteTimeGetCurrent() - gT0; }

static NSString *Ports(NSArray<AVAudioSessionPortDescription *> *ports) {
  NSMutableArray<NSString *> *a = [NSMutableArray array];
  for (AVAudioSessionPortDescription *p in ports) [a addObject:p.portType];
  return Field([a componentsJoinedByString:@","]);
}

// Logs interruptions, route changes, media server resets, app state and
// engine configuration changes, with the time since launch.
static void ObserveEvents(void) {
  NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
  [nc addObserverForName:AVAudioSessionInterruptionNotification object:nil queue:nil
              usingBlock:^(NSNotification *n) {
                NSDictionary *u = n.userInfo;
                Report(@"event\tt=%.2f\tinterruption\ttype=%@\toptions=%@\treason=%@", T(),
                       Field(u[AVAudioSessionInterruptionTypeKey]),
                       Field(u[AVAudioSessionInterruptionOptionKey]),
                       Field(u[AVAudioSessionInterruptionReasonKey]));
              }];
  [nc addObserverForName:AVAudioSessionRouteChangeNotification object:nil queue:nil
              usingBlock:^(NSNotification *n) {
                AVAudioSessionRouteDescription *r = AVAudioSession.sharedInstance.currentRoute;
                Report(@"event\tt=%.2f\trouteChange\treason=%@\tin=[%@]\tout=[%@]", T(),
                       Field(n.userInfo[AVAudioSessionRouteChangeReasonKey]), Ports(r.inputs),
                       Ports(r.outputs));
              }];
  NSDictionary<NSNotificationName, NSString *> *plain = @{
    AVAudioSessionMediaServicesWereLostNotification : @"mediaServicesLost",
    AVAudioSessionMediaServicesWereResetNotification : @"mediaServicesReset",
    AVAudioEngineConfigurationChangeNotification : @"engineConfigChange",
    UIApplicationWillResignActiveNotification : @"willResignActive",
    UIApplicationDidEnterBackgroundNotification : @"didEnterBackground",
    UIApplicationWillEnterForegroundNotification : @"willEnterForeground",
    UIApplicationDidBecomeActiveNotification : @"didBecomeActive",
  };
  [plain enumerateKeysAndObjectsUsingBlock:^(NSNotificationName name, NSString *label,
                                             __unused BOOL *stop) {
    [nc addObserverForName:name object:nil queue:nil usingBlock:^(__unused NSNotification *n) {
      Report(@"event\tt=%.2f\t%@", T(), label);
    }];
  }];
}

// -override-at <s>: an app-side route change. At s seconds after the first
// recording starts, override the output port to the receiver; 2 s later, back
// to the speaker.
static void ScheduleOverride(void) {
  double at = ArgNumber(@"-override-at", 0, 3600);
  if (at <= 0) return;
  dispatch_queue_t q = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(at * NSEC_PER_SEC)), q, ^{
    NSError *e = nil;
    BOOL ok = [AVAudioSession.sharedInstance overrideOutputAudioPort:AVAudioSessionPortOverrideNone
                                                               error:&e];
    Report(@"event\tt=%.2f\toverride\tport=none\tok=%d\terror=%@", T(), ok, ErrStr(e));
  });
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((at + 2) * NSEC_PER_SEC)), q, ^{
    NSError *e = nil;
    BOOL ok = [AVAudioSession.sharedInstance
        overrideOutputAudioPort:AVAudioSessionPortOverrideSpeaker
                          error:&e];
    Report(@"event\tt=%.2f\toverride\tport=speaker\tok=%d\terror=%@", T(), ok, ErrStr(e));
  });
}

#pragma mark - Analysis

// The strongest frequency in a Hann window of 2^log2n samples, or 0 for silence.
static double PeakHz(const float *x, vDSP_Length log2n, double rate) {
  vDSP_Length n = (vDSP_Length)1 << log2n;
  FFTSetup setup = vDSP_create_fftsetup(log2n, kFFTRadix2);
  float *win = malloc(n * sizeof(float));
  float *tmp = malloc(n * sizeof(float));
  float *re = malloc(n / 2 * sizeof(float));
  float *im = malloc(n / 2 * sizeof(float));
  float *mag = malloc(n / 2 * sizeof(float));
  double peakHz = 0;
  if (setup != NULL && win != NULL && tmp != NULL && re != NULL && im != NULL && mag != NULL) {
    vDSP_hann_window(win, n, vDSP_HANN_NORM);
    vDSP_vmul(x, 1, win, 1, tmp, 1, n);
    DSPSplitComplex sc = {re, im};
    vDSP_ctoz((const DSPComplex *)tmp, 2, &sc, 1, n / 2);
    vDSP_fft_zrip(setup, &sc, 1, log2n, kFFTDirection_Forward);
    sc.imagp[0] = 0;  // packed Nyquist
    vDSP_zvmags(&sc, 1, mag, 1, n / 2);
    float maxv = 0;
    vDSP_Length maxi = 0;
    vDSP_maxvi(mag + 1, 1, &maxv, &maxi, n / 2 - 2);
    maxi += 1;
    // maxv is 0 for digital silence, which has no strongest frequency.
    if (maxv > 0) {
      // Parabolic interpolation between the bins next to the peak. It applies
      // only to a real local maximum; the first and last bins of the search
      // can be the largest without being one.
      double a = mag[maxi - 1], b = mag[maxi], c = mag[maxi + 1];
      double d = a - 2 * b + c;
      double off = b >= a && b >= c && d < 0 ? 0.5 * (a - c) / d : 0;
      peakHz = ((double)maxi + off) * rate / (double)n;
    }
  }
  free(win);
  free(tmp);
  free(re);
  free(im);
  free(mag);
  if (setup != NULL) vDSP_destroy_fftsetup(setup);
  return peakHz;
}

// Reads the whole file as float, then reports per-channel and worst-channel
// RMS level and strongest frequency, plus the recording's monotonic window.
static void Analyze(NSString *mode, NSString *path, double wantSeconds, uint64_t startNs,
                    uint64_t stopNs) {
  NSError *err = nil;
  AVAudioFile *file = [[AVAudioFile alloc] initForReading:[NSURL fileURLWithPath:path]
                                             commonFormat:AVAudioPCMFormatFloat32
                                              interleaved:NO
                                                    error:&err];
  if (file == nil) {
    Report(@"result\t%@\tstatus=no-file\terror=%@\tstartNs=%llu\tstopNs=%llu", mode, ErrStr(err),
           (unsigned long long)startNs, (unsigned long long)stopNs);
    return;
  }
  double rate = file.processingFormat.sampleRate;
  if (file.length <= 0 || file.length > UINT32_MAX || !(rate > 0)) {
    Report(@"result\t%@\tstatus=empty\tfileRate=%.0f\tstartNs=%llu\tstopNs=%llu", mode, rate,
           (unsigned long long)startNs, (unsigned long long)stopNs);
    return;
  }
  AVAudioFrameCount frames = (AVAudioFrameCount)file.length;
  AVAudioPCMBuffer *buf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:file.processingFormat
                                                        frameCapacity:frames];
  if (buf == nil || ![file readIntoBuffer:buf error:&err]) {
    Report(@"result\t%@\tstatus=read-failed\terror=%@\tstartNs=%llu\tstopNs=%llu", mode,
           ErrStr(err), (unsigned long long)startNs, (unsigned long long)stopNs);
    return;
  }
  // A file can give fewer frames than its length says, or none.
  frames = buf.frameLength;
  AVAudioChannelCount channels = buf.format.channelCount;
  if (frames == 0 || channels == 0 || buf.floatChannelData == NULL) {
    Report(@"result\t%@\tstatus=empty\tfileRate=%.0f\tstartNs=%llu\tstopNs=%llu", mode, rate,
           (unsigned long long)startNs, (unsigned long long)stopNs);
    return;
  }

  // The largest power-of-two window that fits, from 2^15 down to 2^8.
  vDSP_Length log2n = 15;
  while (log2n > 8 && ((vDSP_Length)1 << log2n) > frames) log2n--;
  vDSP_Length n = (vDSP_Length)1 << log2n;

  double minDb = 0, maxDb = 0, minHz = 0, maxHz = 0, minDbPeakHz = 0;
  NSMutableArray<NSString *> *chDbStrs = [NSMutableArray arrayWithCapacity:channels];
  NSMutableArray<NSString *> *chHzStrs = [NSMutableArray arrayWithCapacity:channels];
  for (AVAudioChannelCount ch = 0; ch < channels; ch++) {
    const float *x = buf.floatChannelData[ch];
    if (x == NULL) {
      Report(@"result\t%@\tstatus=empty\tfileRate=%.0f\tstartNs=%llu\tstopNs=%llu", mode, rate,
             (unsigned long long)startNs, (unsigned long long)stopNs);
      return;
    }
    float rms = 0;
    vDSP_rmsqv(x, 1, &rms, frames);
    double chDb = rms > 0 ? 20 * log10(rms) : -200;
    double chPeakHz = frames >= n ? PeakHz(x + (frames - n) / 2, log2n, rate) : 0;
    [chDbStrs addObject:[NSString stringWithFormat:@"%.1f", chDb]];
    [chHzStrs addObject:[NSString stringWithFormat:@"%.1f", chPeakHz]];
    if (ch == 0) {
      minDb = maxDb = chDb;
      minHz = maxHz = chPeakHz;
      minDbPeakHz = chPeakHz;
    } else {
      if (chDb < minDb) {
        minDb = chDb;
        minDbPeakHz = chPeakHz;
      }
      if (chDb > maxDb) maxDb = chDb;
      if (chPeakHz < minHz) minHz = chPeakHz;
      if (chPeakHz > maxHz) maxHz = chPeakHz;
    }
  }

  // Overall rmsDb and peakHz reflect the worst channel so a broken right
  // channel fails both tone and silence assertions without breaking single-channel
  // consumers:
  // - All silent (<= -100 dB): report loudest dB and highest peakHz so any stray
  //   tone fails a silence check.
  // - Mixed silent and non-silent: report silent dB with the non-zero peakHz
  //   (failing both tone and silence checks), or louder dB when peaks are 0.
  // - All non-silent: report quietest dB, and 0 Hz if channels disagree by > 1%.
  double db = minDb;
  double peakHz = minDbPeakHz;
  if (maxDb <= -100) {
    db = maxDb;
    peakHz = maxHz;
  } else if (minDb <= -100) {
    if (maxHz > 0) {
      db = minDb;
      peakHz = maxHz;
    } else {
      db = maxDb;
      peakHz = 0;
    }
  } else if (minHz < maxHz * 0.99) {
    peakHz = 0;
  }

  Report(@"result\t%@\tstatus=ok\tfileRate=%.0f\tframes=%u\tseconds=%.3f\twantSeconds=%.1f"
         @"\trmsDb=%.1f\tpeakHz=%.1f\tchannels=%u\tchannelRmsDb=%@\tchannelPeakHz=%@"
         @"\tstartNs=%llu\tstopNs=%llu\tfile=%@",
         mode, rate, frames, frames / rate, wantSeconds, db, peakHz, channels,
         [chDbStrs componentsJoinedByString:@","], [chHzStrs componentsJoinedByString:@","],
         (unsigned long long)startNs, (unsigned long long)stopNs, path.lastPathComponent);
}

#pragma mark - Shared sink for the C APIs

enum { kMaxRenderFrames = 4096 };

// Preallocated mono float store. The audio thread only copies into it.
typedef struct {
  float *data;
  size_t cap;
  _Atomic size_t used;
  AudioUnit unit;
  // For AudioUnitRender. `render` owns the samples: a unit can point the
  // list's mData at its own memory, so the list is not used to free them.
  AudioBufferList *abl;
  float *render;
  _Atomic int renderErr;
  _Atomic int callbacks;
  _Atomic bool stopping;  // AudioQueue: do not give buffers back to the queue
} Sink;

static void SinkFree(Sink *s) {
  if (s == NULL) return;
  free(s->data);
  free(s->render);
  free(s->abl);
  free(s);
}

static Sink *SinkCreate(double rate, double seconds, BOOL forRender) {
  Sink *s = calloc(1, sizeof(Sink));
  if (s == NULL) return NULL;
  // 2 s of room, because a stop is not exact.
  s->cap = (size_t)(rate * (seconds + 2));
  s->data = calloc(s->cap, sizeof(float));
  BOOL ok = s->data != NULL;
  if (forRender) {
    s->abl = calloc(1, sizeof(AudioBufferList));
    s->render = calloc(kMaxRenderFrames, sizeof(float));
    ok = ok && s->abl != NULL && s->render != NULL;
  }
  if (!ok) {
    SinkFree(s);
    return NULL;
  }
  return s;
}

// Only the one audio thread writes `used`. The recording thread reads it
// during the recording (SleepAndReportInput) and after the audio has stopped.
static void SinkAppend(Sink *s, const float *src, size_t n) {
  size_t used = atomic_load_explicit(&s->used, memory_order_relaxed);
  if (src == NULL || n == 0 || used >= s->cap) return;
  if (n > s->cap - used) n = s->cap - used;
  memcpy(s->data + used, src, n * sizeof(float));
  atomic_store_explicit(&s->used, used + n, memory_order_release);
}

// Sleeps until `seconds` after `startNs`. When the audio thread has stored its
// first frames, it writes one `input` line. A test that changes the feed
// during a recording waits for this line: after it, the recording reads the
// feed. A started unit does not show this, because its first callback can
// come later.
static void SleepAndReportInput(NSString *mode, Sink *s, uint64_t startNs, double seconds) {
  uint64_t endNs = startNs + (uint64_t)(seconds * 1e9);
  while (atomic_load_explicit(&s->used, memory_order_acquire) == 0 && NowNs() < endNs) {
    usleep(2000);
  }
  size_t used = atomic_load_explicit(&s->used, memory_order_acquire);
  if (used > 0) {
    Report(@"input\t%@\tpid=%d\tframes=%zu\tafterMs=%.1f", mode, getpid(), used,
           (double)(NowNs() - startNs) / 1e6);
  }
  uint64_t nowNs = NowNs();
  if (nowNs < endNs) [NSThread sleepForTimeInterval:(double)(endNs - nowNs) / 1e9];
}

static BOOL WriteFloats(NSString *path, const float *data, size_t n, double rate, NSError **err) {
  AVAudioFormat *fmt = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                        sampleRate:rate
                                                          channels:1
                                                       interleaved:NO];
  AVAudioFile *f = [[AVAudioFile alloc] initForWriting:[NSURL fileURLWithPath:path]
                                              settings:fmt.settings
                                                 error:err];
  if (f == nil) return NO;
  if (n == 0) return YES;
  AVAudioPCMBuffer *b = [[AVAudioPCMBuffer alloc] initWithPCMFormat:fmt
                                                      frameCapacity:(AVAudioFrameCount)n];
  if (b == nil) {
    if (err != NULL) *err = [NSError errorWithDomain:NSPOSIXErrorDomain code:ENOMEM userInfo:nil];
    return NO;
  }
  memcpy(b.floatChannelData[0], data, n * sizeof(float));
  b.frameLength = (AVAudioFrameCount)n;
  return [f writeFromBuffer:b error:err];
}

static AudioStreamBasicDescription MonoFloat(double rate) {
  AudioStreamBasicDescription d = {0};
  d.mSampleRate = rate;
  d.mFormatID = kAudioFormatLinearPCM;
  d.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
  d.mChannelsPerFrame = 1;
  d.mBitsPerChannel = 32;
  d.mBytesPerFrame = sizeof(float);
  d.mFramesPerPacket = 1;
  d.mBytesPerPacket = sizeof(float);
  return d;
}

// Reports a failed step and makes the enclosing function return NO. The
// caller of that function releases what the function made.
#define CHECK(label, expr)                                         \
  do {                                                             \
    OSStatus _e = (expr);                                          \
    if (_e != noErr) {                                             \
      Report(@"result\t%@\tstatus=fail\tstep=%s\terror=%@", mode,  \
             label, OSStr(_e));                                    \
      return NO;                                                   \
    }                                                              \
  } while (0)

#pragma mark - IO units (RemoteIO, VoiceProcessingIO)

static OSStatus InputProc(void *ref, AudioUnitRenderActionFlags *flags,
                          const AudioTimeStamp *ts, __unused UInt32 bus, UInt32 frames,
                          __unused AudioBufferList *io) {
  Sink *s = ref;
  atomic_fetch_add_explicit(&s->callbacks, 1, memory_order_relaxed);
  // RunIOUnit sets the unit's maximum slice to kMaxRenderFrames.
  OSStatus e = kAudioUnitErr_TooManyFramesToProcess;
  if (frames <= kMaxRenderFrames) {
    s->abl->mNumberBuffers = 1;
    s->abl->mBuffers[0].mNumberChannels = 1;
    s->abl->mBuffers[0].mData = s->render;
    s->abl->mBuffers[0].mDataByteSize = frames * (UInt32)sizeof(float);
    e = AudioUnitRender(s->unit, flags, ts, 1, frames, s->abl);
  }
  if (e != noErr) {
    int expected = 0;
    atomic_compare_exchange_strong_explicit(&s->renderErr, &expected, (int)e,
                                            memory_order_release, memory_order_relaxed);
    return e;
  }
  // The unit says how much it gave, and can give less than was asked.
  if (s->abl->mNumberBuffers == 0) return noErr;
  size_t got = s->abl->mBuffers[0].mDataByteSize / sizeof(float);
  if (got > frames) got = frames;
  SinkAppend(s, s->abl->mBuffers[0].mData, got);
  return noErr;
}

static OSStatus SilenceProc(__unused void *ref, AudioUnitRenderActionFlags *flags,
                            __unused const AudioTimeStamp *ts, __unused UInt32 bus,
                            __unused UInt32 frames, AudioBufferList *io) {
  if (io != NULL) {
    for (UInt32 i = 0; i < io->mNumberBuffers; i++) {
      if (io->mBuffers[i].mData != NULL && io->mBuffers[i].mDataByteSize > 0) {
        memset(io->mBuffers[i].mData, 0, io->mBuffers[i].mDataByteSize);
      }
    }
  }
  if (flags != NULL) *flags |= kAudioUnitRenderAction_OutputIsSilence;
  return noErr;
}

// Makes s->unit, records for `seconds` and stops the unit.
static BOOL RunIOUnit(NSString *mode, AudioComponent comp, Sink *s, double rate, double seconds,
                      uint64_t *startNs, uint64_t *stopNs) {
  CHECK("new", AudioComponentInstanceNew(comp, &s->unit));
  UInt32 maxFrames = kMaxRenderFrames;
  CHECK("max-frames", AudioUnitSetProperty(s->unit, kAudioUnitProperty_MaximumFramesPerSlice,
                                           kAudioUnitScope_Global, 0, &maxFrames,
                                           sizeof(maxFrames)));
  UInt32 one = 1;
  CHECK("enable-input", AudioUnitSetProperty(s->unit, kAudioOutputUnitProperty_EnableIO,
                                             kAudioUnitScope_Input, 1, &one, sizeof(one)));
  AudioStreamBasicDescription fmt = MonoFloat(rate);
  CHECK("format-in", AudioUnitSetProperty(s->unit, kAudioUnitProperty_StreamFormat,
                                          kAudioUnitScope_Output, 1, &fmt, sizeof(fmt)));
  // VoiceProcessingIO needs its output side; RemoteIO keeps it too, playing silence.
  CHECK("format-out", AudioUnitSetProperty(s->unit, kAudioUnitProperty_StreamFormat,
                                           kAudioUnitScope_Input, 0, &fmt, sizeof(fmt)));
  AURenderCallbackStruct out = {SilenceProc, s};
  CHECK("render-cb", AudioUnitSetProperty(s->unit, kAudioUnitProperty_SetRenderCallback,
                                          kAudioUnitScope_Input, 0, &out, sizeof(out)));
  AURenderCallbackStruct in = {InputProc, s};
  CHECK("input-cb", AudioUnitSetProperty(s->unit, kAudioOutputUnitProperty_SetInputCallback,
                                         kAudioUnitScope_Global, 1, &in, sizeof(in)));
  CHECK("init", AudioUnitInitialize(s->unit));
  CHECK("start", AudioOutputUnitStart(s->unit));
  *startNs = NowNs();
  SleepAndReportInput(mode, s, *startNs, seconds);
  *stopNs = NowNs();
  AudioOutputUnitStop(s->unit);
  return YES;
}

static BOOL RecordIOUnit(NSString *mode, OSType subtype, double rate, double seconds,
                         NSString *path, uint64_t *startNs, uint64_t *stopNs) {
  AudioComponentDescription desc = {kAudioUnitType_Output, subtype,
                                    kAudioUnitManufacturer_Apple, 0, 0};
  AudioComponent comp = AudioComponentFindNext(NULL, &desc);
  if (comp == NULL) {
    Report(@"result\t%@\tstatus=fail\tstep=find-component", mode);
    return NO;
  }
  Sink *s = SinkCreate(rate, seconds, YES);
  if (s == NULL) {
    Report(@"result\t%@\tstatus=fail\tstep=alloc", mode);
    return NO;
  }
  BOOL ok = RunIOUnit(mode, comp, s, rate, seconds, startNs, stopNs);
  // The unit goes before the sink, so no callback can run on freed memory.
  if (s->unit != NULL) {
    AudioUnitUninitialize(s->unit);
    AudioComponentInstanceDispose(s->unit);
  }
  if (ok) {
    size_t used = atomic_load_explicit(&s->used, memory_order_acquire);
    int renderErr = atomic_load_explicit(&s->renderErr, memory_order_acquire);
    Report(@"io\t%@\tcallbacks=%d\trenderErr=%@\tframes=%zu", mode,
           atomic_load_explicit(&s->callbacks, memory_order_relaxed), OSStr(renderErr), used);
    NSError *err = nil;
    ok = WriteFloats(path, s->data, used, rate, &err);
    if (!ok) {
      Report(@"result\t%@\tstatus=fail\tstep=write\terror=%@\tstartNs=%llu\tstopNs=%llu", mode,
             ErrStr(err), (unsigned long long)*startNs, (unsigned long long)*stopNs);
    } else if (renderErr != noErr) {
      // Keep the partial file written above for diagnostics.
      Report(@"result\t%@\tstatus=fail\tstep=render\terror=%@\tstartNs=%llu\tstopNs=%llu", mode,
             OSStr(renderErr), (unsigned long long)*startNs, (unsigned long long)*stopNs);
      ok = NO;
    }
  }
  SinkFree(s);
  return ok;
}

#pragma mark - AudioQueue

static void QueueProc(void *ref, AudioQueueRef q, AudioQueueBufferRef b,
                      __unused const AudioTimeStamp *ts, __unused UInt32 n,
                      __unused const AudioStreamPacketDescription *d) {
  Sink *s = ref;
  if (b == NULL) return;
  // A stop hands back the buffers it holds, and those can be empty.
  if (b->mAudioData != NULL && b->mAudioDataByteSize > 0) {
    atomic_fetch_add_explicit(&s->callbacks, 1, memory_order_relaxed);
    SinkAppend(s, b->mAudioData, b->mAudioDataByteSize / sizeof(float));
  }
  if (!atomic_load_explicit(&s->stopping, memory_order_acquire)) {
    AudioQueueEnqueueBuffer(q, b, 0, NULL);
  }
}

// Makes *q, records for `seconds` and stops the queue.
static BOOL RunQueue(NSString *mode, AudioQueueRef *q, Sink *s, double rate, double seconds,
                     uint64_t *startNs, uint64_t *stopNs) {
  AudioStreamBasicDescription fmt = MonoFloat(rate);
  CHECK("new-input", AudioQueueNewInput(&fmt, QueueProc, s, NULL, NULL, 0, q));
  for (int i = 0; i < 3; i++) {
    AudioQueueBufferRef b = NULL;
    // 100 ms for each buffer, and not less than one frame.
    UInt32 bufferFrames = MAX((UInt32)1, (UInt32)(rate / 10));
    CHECK("alloc", AudioQueueAllocateBuffer(*q, bufferFrames * (UInt32)sizeof(float), &b));
    CHECK("enqueue", AudioQueueEnqueueBuffer(*q, b, 0, NULL));
  }
  CHECK("start", AudioQueueStart(*q, NULL));
  *startNs = NowNs();
  SleepAndReportInput(mode, s, *startNs, seconds);
  *stopNs = NowNs();
  atomic_store_explicit(&s->stopping, true, memory_order_release);
  AudioQueueStop(*q, true);
  return YES;
}

static BOOL RecordQueue(NSString *mode, double rate, double seconds, NSString *path,
                        uint64_t *startNs, uint64_t *stopNs) {
  Sink *s = SinkCreate(rate, seconds, NO);
  if (s == NULL) {
    Report(@"result\t%@\tstatus=fail\tstep=alloc", mode);
    return NO;
  }
  AudioQueueRef q = NULL;
  BOOL ok = RunQueue(mode, &q, s, rate, seconds, startNs, stopNs);
  // The queue goes before the sink, so no callback can run on freed memory.
  // Disposal also frees the queue's buffers.
  if (q != NULL) AudioQueueDispose(q, true);
  if (ok) {
    size_t used = atomic_load_explicit(&s->used, memory_order_acquire);
    Report(@"io\t%@\tcallbacks=%d\tframes=%zu", mode,
           atomic_load_explicit(&s->callbacks, memory_order_relaxed), used);
    NSError *err = nil;
    ok = WriteFloats(path, s->data, used, rate, &err);
    if (!ok) {
      Report(@"result\t%@\tstatus=fail\tstep=write\terror=%@\tstartNs=%llu\tstopNs=%llu", mode,
             ErrStr(err), (unsigned long long)*startNs, (unsigned long long)*stopNs);
    }
  }
  SinkFree(s);
  return ok;
}

#undef CHECK

#pragma mark - AVAudioRecorder

static BOOL RecordRecorder(NSString *mode, BOOL aac, double rate, double seconds,
                           NSString *path, uint64_t *startNs, uint64_t *stopNs) {
  NSDictionary<NSString *, id> *settings = @{
    AVFormatIDKey : @(kAudioFormatLinearPCM),
    AVSampleRateKey : @(rate),
    AVNumberOfChannelsKey : @1,
    AVLinearPCMBitDepthKey : @16,
    AVLinearPCMIsFloatKey : @NO,
  };
  if (aac) {
    settings = @{
      AVFormatIDKey : @(kAudioFormatMPEG4AAC),
      AVSampleRateKey : @(rate),
      AVNumberOfChannelsKey : @2,
      AVEncoderBitRateKey : @128000,
      AVEncoderAudioQualityKey : @(AVAudioQualityMax),
    };
  }
  NSError *err = nil;
  AVAudioRecorder *r = [[AVAudioRecorder alloc] initWithURL:[NSURL fileURLWithPath:path]
                                                   settings:settings
                                                      error:&err];
  if (r == nil) {
    Report(@"result\t%@\tstatus=fail\tstep=init\terror=%@", mode, ErrStr(err));
    return NO;
  }
  if (![r prepareToRecord]) {
    Report(@"result\t%@\tstatus=fail\tstep=prepareToRecord", mode);
    return NO;
  }
  if (![r recordForDuration:seconds]) {
    Report(@"result\t%@\tstatus=fail\tstep=record", mode);
    return NO;
  }
  *startNs = NowNs();
  NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds + 3];
  while (r.isRecording && deadline.timeIntervalSinceNow > 0) {
    [NSThread sleepForTimeInterval:0.05];
  }
  *stopNs = NowNs();
  [r stop];
  return YES;
}

#pragma mark - AVAudioEngine

static BOOL RecordEngine(NSString *mode, double seconds, NSString *path, uint64_t *startNs,
                         uint64_t *stopNs) {
  AVAudioEngine *engine = [[AVAudioEngine alloc] init];
  AVAudioInputNode *input = engine.inputNode;
  AVAudioFormat *fmt = [input outputFormatForBus:0];
  Report(@"engine\tinputFormat=%@", Field(fmt));
  if (fmt.sampleRate == 0 || fmt.channelCount == 0) {
    Report(@"result\t%@\tstatus=fail\tstep=input-format", mode);
    return NO;
  }
  NSError *err = nil;
  __block AVAudioFile *file = [[AVAudioFile alloc] initForWriting:[NSURL fileURLWithPath:path]
                                                         settings:fmt.settings
                                                     commonFormat:AVAudioPCMFormatFloat32
                                                      interleaved:NO
                                                            error:&err];
  if (file == nil) {
    Report(@"result\t%@\tstatus=fail\tstep=file\terror=%@", mode, ErrStr(err));
    return NO;
  }
  // The tap block runs on an audio thread and can still run while the engine
  // stops. The lock guards the file and the counts; after `stopped` is set,
  // a late block writes nothing, so the file is complete when it is read.
  NSLock *lock = [[NSLock alloc] init];
  __block BOOL stopped = NO;
  __block int taps = 0;
  __block int writeErrors = 0;
  __block NSError *writeErr = nil;
  [input installTapOnBus:0
              bufferSize:kMaxRenderFrames
                  format:fmt
                   block:^(AVAudioPCMBuffer *buffer, __unused AVAudioTime *when) {
                     [lock lock];
                     if (!stopped) {
                       taps++;
                       NSError *e = nil;
                       if (![file writeFromBuffer:buffer error:&e]) {
                         writeErrors++;
                         if (writeErr == nil) writeErr = e;
                       }
                     }
                     [lock unlock];
                   }];
  [engine prepare];
  BOOL started = [engine startAndReturnError:&err];
  if (started) {
    *startNs = NowNs();
    [NSThread sleepForTimeInterval:seconds];
    *stopNs = NowNs();
  }
  [engine stop];
  [input removeTapOnBus:0];
  [lock lock];
  stopped = YES;
  // Before iOS 18 the file closes when the last reference to it goes.
  if (@available(iOS 18.0, *)) [file close];
  file = nil;
  int tapCount = taps, failedWrites = writeErrors;
  NSError *firstWriteErr = writeErr;
  [lock unlock];
  if (!started) {
    Report(@"result\t%@\tstatus=fail\tstep=start\terror=%@", mode, ErrStr(err));
    return NO;
  }
  Report(@"io\t%@\ttaps=%d\twriteErrors=%d", mode, tapCount, failedWrites);
  if (failedWrites > 0) {
    Report(@"result\t%@\tstatus=fail\tstep=write\terror=%@\tstartNs=%llu\tstopNs=%llu", mode,
           ErrStr(firstWriteErr), (unsigned long long)*startNs, (unsigned long long)*stopNs);
    return NO;
  }
  return YES;
}

#pragma mark - Driver

static BOOL IsKnownMode(NSString *mode) {
  return [@[ @"recorder", @"engine", @"remoteio", @"vpio", @"queue" ] containsObject:mode];
}

// `mode` is a known mode. It is part of the recording's file name.
static void RunOnce(NSString *mode, BOOL aac, double rate, double seconds, int n) {
  NSString *path = DocPath([NSString stringWithFormat:@"%@-%d.%@", mode, n, aac ? @"m4a" : @"caf"]);
  [[NSFileManager defaultManager] removeItemAtPath:path error:NULL];
  Report(@"start\t%@\tpid=%d\trun=%d\trate=%.0f\tseconds=%.1f\tt=%.2f", mode, getpid(), n, rate,
         seconds, T());
  if (n == 1) ScheduleOverride();
  uint64_t startNs = 0, stopNs = 0;
  BOOL ok = NO;
  if ([mode isEqualToString:@"recorder"]) {
    ok = RecordRecorder(mode, aac, rate, seconds, path, &startNs, &stopNs);
  } else if ([mode isEqualToString:@"engine"]) {
    ok = RecordEngine(mode, seconds, path, &startNs, &stopNs);
  } else if ([mode isEqualToString:@"remoteio"]) {
    ok = RecordIOUnit(mode, kAudioUnitSubType_RemoteIO, rate, seconds, path, &startNs, &stopNs);
  } else if ([mode isEqualToString:@"vpio"]) {
    ok = RecordIOUnit(mode, kAudioUnitSubType_VoiceProcessingIO, rate, seconds, path, &startNs,
                      &stopNs);
  } else if ([mode isEqualToString:@"queue"]) {
    ok = RecordQueue(mode, rate, seconds, path, &startNs, &stopNs);
  }
  if (ok) Analyze(mode, path, seconds, startNs, stopNs);
}

static void Run(void) {
  NSString *mode = Field(Arg(@"-mode", @"recorder"));
  BOOL aac = [mode isEqualToString:@"recorder"] && [Arg(@"-format", @"pcm") isEqualToString:@"aac"];
  double rate = ArgNumber(@"-rate", 48000, 384000);
  double seconds = ArgNumber(@"-seconds", 2, 3600);
  int repeat = (int)ArgNumber(@"-repeat", 1, 1000);
  if (repeat < 1) repeat = 1;
  double delayMs = ArgNumber(@"-delay", 0, 3600 * 1000);

  AVAudioSession *s = AVAudioSession.sharedInstance;
  Report(@"permission\trecordPermission=%@", RecordPermissionName());
  ReportSession(@"before-setup");
  NSError *err = nil;
  BOOL ok = [s setCategory:AVAudioSessionCategoryPlayAndRecord
                      mode:AVAudioSessionModeDefault
                   options:AVAudioSessionCategoryOptionDefaultToSpeaker
                     error:&err];
  Report(@"setup\tsetCategory=%d\terror=%@", ok, ErrStr(err));
  err = nil;
  ok = [s setPreferredSampleRate:rate error:&err];
  Report(@"setup\tsetPreferredSampleRate=%d\terror=%@", ok, ErrStr(err));
  err = nil;
  ok = [s setActive:YES error:&err];
  Report(@"setup\tsetActive=%d\terror=%@", ok, ErrStr(err));
  ReportSession(@"after-setup");
  ReportHealth(@"after-setup");

  if (IsKnownMode(mode)) {
    if (delayMs > 0) [NSThread sleepForTimeInterval:delayMs / 1000];
    for (int i = 1; i <= repeat; i++) RunOnce(mode, aac, rate, seconds, i);
  } else {
    // No start line: the fixture records nothing and touches no file.
    Report(@"result\t%@\tstatus=unknown-mode", mode);
  }
  ReportHealth(@"after-recording");
  Report(@"done\t%@\tpid=%d", mode, getpid());
  if (ArgIsOne(@"-exit")) ExitNow();
}

#pragma mark - App

// @ref LLP 0014#support-statement — UIKit stops an app linked with the iOS 27 SDK at launch if it does not adopt the scene lifecycle
@interface FixtureSceneDelegate : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) UIWindow *window;
@end

@implementation FixtureSceneDelegate
- (void)scene:(UIScene *)scene
    willConnectToSession:(UISceneSession *)session
                 options:(UISceneConnectionOptions *)connectionOptions {
  if (![scene isKindOfClass:UIWindowScene.class]) return;
  self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
  UIViewController *vc = [[UIViewController alloc] init];
  vc.view.backgroundColor = UIColor.systemBackgroundColor;
  UILabel *label = [[UILabel alloc] initWithFrame:vc.view.bounds];
  label.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
  label.textAlignment = NSTextAlignmentCenter;
  label.text = @"ServeSimMicFixture";
  [vc.view addSubview:label];
  self.window.rootViewController = vc;
  [self.window makeKeyAndVisible];
}
@end

@interface FixtureAppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation FixtureAppDelegate
- (BOOL)application:(UIApplication *)application
    didFinishLaunchingWithOptions:(NSDictionary *)launchOptions {
  ObserveEvents();
  // Ask for permission first; a denied prompt is a result too.
  RequestRecordPermission(^(BOOL granted) {
    Report(@"permission\tgranted=%d", granted);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      Run();
    });
  });
  return YES;
}

- (UISceneConfiguration *)application:(UIApplication *)application
    configurationForConnectingSceneSession:(UISceneSession *)session
                                   options:(UISceneConnectionOptions *)options {
  UISceneConfiguration *configuration =
      [UISceneConfiguration configurationWithName:nil sessionRole:session.role];
  configuration.delegateClass = FixtureSceneDelegate.class;
  return configuration;
}
@end

int main(int argc, char *argv[]) {
  @autoreleasepool {
    gT0 = CFAbsoluteTimeGetCurrent();
    NSString *results = DocPath(@"results.tsv");
    [[NSFileManager defaultManager]
              createDirectoryAtPath:results.stringByDeletingLastPathComponent
        withIntermediateDirectories:YES
                         attributes:nil
                              error:NULL];
    if (ArgIsOne(@"-clear-results")) [[NSData data] writeToFile:results atomically:NO];
    return UIApplicationMain(argc, argv, nil, NSStringFromClass(FixtureAppDelegate.class));
  }
}
