// SPDX-License-Identifier: MIT
// Capture agent preloaded into the Android Emulator's QEMU process
// (DYLD_INSERT_LIBRARIES on macOS, LD_PRELOAD on Linux). It hooks gfxstream's
// display post, copies posted color buffers out of the renderer, encodes them to
// H.264, and serves up to kMaxConsumers consumers on a Unix socket. Each consumer is a live stream
// or a recording, with its own encoder; one Hub or several Hubs can use the same emulator.
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <tuple>
#include <vector>
#include "encoder.h"
#include "encoder-wake.h"
#include "lag-tail.h"
#include "socket-input.h"
#include "callback.h"
#include "frame-source.h"
#include "frida-gum.h"
#include "gfxstream.h"
#include "log.h"
#include "protocol.h"

// The package version; the build passes it from package.json.
#ifndef EXPO_EMULATOR_CAPTURE_VERSION
#define EXPO_EMULATOR_CAPTURE_VERSION "0.0.0-dev"
#endif

namespace expo_capture {

// Constant-initialized: the constructor below runs before dynamic initializers
// in this file, so `= stderr` here would overwrite the log file it opens.
FILE* logFile = nullptr;
std::mutex logMutex;

void logLine(const char* format, ...) noexcept {
  char line[1024];
  va_list args;
  va_start(args, format);
  vsnprintf(line, sizeof(line), format, args);
  va_end(args);
  try {
    std::lock_guard<std::mutex> guard(logMutex);
    FILE* out = logFile ? logFile : stderr;
    fprintf(out, "[expo-emulator-capture] %s\n", line);
    fflush(out);
  } catch (...) {
    // Logging an exception must not throw another one across a callback boundary.
  }
}

namespace {

#if defined(__APPLE__)
constexpr const char* kPlatform = "darwin-arm64";
constexpr const char* kPreloadVariable = "DYLD_INSERT_LIBRARIES";
constexpr const char* kRendererModule = "libgfxstream_backend.dylib";
constexpr int kSendFlags = 0;  // SO_NOSIGPIPE is set on the socket instead.
const char* programName() { return getprogname(); }
#else
constexpr const char* kPlatform = "linux-x64";
constexpr const char* kPreloadVariable = "LD_PRELOAD";
constexpr const char* kRendererModule = "libgfxstream_backend.so";
constexpr int kSendFlags = MSG_NOSIGNAL;
const char* programName() { return program_invocation_short_name; }
#endif

using Clock = std::chrono::steady_clock;
constexpr int kNativeFps = 60;
// Per role: above the first limit, delta frames are dropped, and a keyframe is requested once the
// queue drains to half. Keyframes and control records are never dropped; a consumer whose queue
// grows past the second limit stopped reading, and the agent closes it. The recording's consumer
// writes to a local disk, so it gets more room before frames go missing from the file.
constexpr size_t kMaxQueuedOutputBytes[kRoleCount] = {8 * 1024 * 1024, 64 * 1024 * 1024};
constexpr size_t kMaxBufferedOutputBytes[kRoleCount] = {32 * 1024 * 1024, 128 * 1024 * 1024};
constexpr int kSocketBufferBytes = 4 * 1024 * 1024;
constexpr size_t kMaxPendingFrames = 2;
// Lag read: each post copies the frame of the post before, which the renderer has finished.
// The frame of a post that stays the last one for this long is copied on the capture thread
// (the tail rule), so a still screen shows its newest frame.

// Every consumer slot, and a few connections that have not sent 'S' yet.
constexpr size_t kMaxConnections = kMaxConsumers + 4;
// @ref LLP 0018#recording-keyframes — keyframes at most a second apart, as serve-sim's recorder
constexpr int kRecordingKeyFrameIntervalSeconds = 1;
constexpr int kStreamKeyFrameIntervalSeconds = 10;

std::string jsonEscape(const std::string& text) {
  std::string out;
  for (char c : text) {
    if (c == '"' || c == '\\') out += '\\';
    if (uint8_t(c) < 0x20) continue;
    out += c;
  }
  return out;
}

struct OutputRecord {
  std::vector<uint8_t> bytes;  // Header and payload.
  bool droppable = false;      // Delta frames may be dropped under backpressure.
};

struct PendingFrame {
  CapturedFrame frame;
  uint64_t ptsUs = 0;
  std::array<uint64_t, kMaxConsumers> generations{};
  // When the frame's own post entered, in microseconds since the agent started; -1 for a frame
  // that the agent captured on demand.
  int64_t postUs = -1;
};

enum class ReadMode { Auto, Post, Lag, LagAsync };

bool immediateTail(ReadMode mode) { return mode == ReadMode::Post; }

const char* readModeName(ReadMode mode) {
  switch (mode) {
    case ReadMode::Post: return "post";
    case ReadMode::Lag: return "lag";
    case ReadMode::LagAsync: return "lag-async";
    default: return "auto";
  }
}

double threadCpuSeconds() {
  timespec time{};
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &time) != 0) return 0;
  return double(time.tv_sec) + double(time.tv_nsec) / 1e9;
}

// Names the calling thread, so per-thread CPU in /proc or a profiler shows the agent's threads.
// On Linux, the threads that x264 starts take the name of the encoder thread.
void nameThread(const char* name) {
#if defined(__APPLE__)
  pthread_setname_np(name);
#else
  pthread_setname_np(pthread_self(), name);  // At most 15 characters.
#endif
}

int64_t threadId() {
#if defined(__APPLE__)
  uint64_t id = 0;
  pthread_threadid_np(nullptr, &id);
  return int64_t(id);
#else
  return int64_t(syscall(SYS_gettid));
#endif
}

// A counter that other threads add to; a stats line reports what it gained since reset().
struct CounterSince {
  const std::atomic<uint64_t>* counter = nullptr;
  uint64_t since = 0;
  void reset() { since = counter ? counter->load() : 0; }
  double gained() const { return counter ? double(counter->load() - since) : 0; }
};

// One consumer's timings and counts, logged every 10 seconds by its encoder thread while it encodes.
// The counters come from the posts, the capture thread and the encoder thread.
struct EncoderStats {
  CounterSince posts, postUs, wholePostUs, offered, pacerSkipped, queueFull, outputDropped,
      encodedBytes;
  uint64_t frames = 0, superseded = 0, stale = 0, latencyFrames = 0;
  double captureMs = 0, waitMs = 0, readMs = 0, encodeMs = 0, convertMs = 0, latencyMs = 0,
         maxLatencyMs = 0;
  double threadCpu = threadCpuSeconds();
  Clock::time_point since = Clock::now();

  void reset() {
    frames = superseded = stale = latencyFrames = 0;
    captureMs = waitMs = readMs = encodeMs = convertMs = latencyMs = maxLatencyMs = 0;
    threadCpu = threadCpuSeconds();
    since = Clock::now();
    for (CounterSince* counter : {&posts, &postUs, &wholePostUs, &offered, &pacerSkipped,
                                  &queueFull, &outputDropped, &encodedBytes})
      counter->reset();
  }
  // latencyMs: from the frame's post to the end of its encode; negative when not known.
  void record(int role, int slot, const CapturedFrame& frame, double frameEncodeMs, double frameConvertMs,
              double frameLatencyMs) {
    frames++;
    captureMs += frame.captureMs;
    waitMs += frame.waitMs;
    readMs += frame.readMs;
    encodeMs += frameEncodeMs;
    convertMs += frameConvertMs;
    if (frameLatencyMs >= 0) {
      latencyFrames++;
      latencyMs += frameLatencyMs;
      maxLatencyMs = std::max(maxLatencyMs, frameLatencyMs);
    }
    double wall = std::chrono::duration<double>(Clock::now() - since).count();
    if (wall < 10) return;
    double cpu = threadCpuSeconds();
    double postCount = posts.gained();
    logLine("stats (%s %d): %.1f fps, posts %.1f/s, render thread %.2f ms per post (whole post "
            "%.2f), capture %.2f ms (wait %.2f, read %.2f), encode %.2f ms (convert %.2f), "
            "encoder thread %.0f%% CPU, offered %.1f/s, dropped %.1f/s pacer, %.1f/s queue, "
            "%.1f/s superseded, %.1f/s stale, %.1f/s output, %.2f Mbit/s, post to encoded "
            "%.1f ms (max %.1f)",
            roleName(role), slot, frames / wall, postCount / wall,
            postCount ? postUs.gained() / 1000 / postCount : 0,
            postCount ? wholePostUs.gained() / 1000 / postCount : 0, captureMs / frames,
            waitMs / frames, readMs / frames, encodeMs / frames, convertMs / frames,
            (cpu - threadCpu) / wall * 100, offered.gained() / wall, pacerSkipped.gained() / wall,
            queueFull.gained() / wall, superseded / wall, stale / wall,
            outputDropped.gained() / wall, encodedBytes.gained() * 8 / wall / 1e6,
            latencyFrames ? latencyMs / double(latencyFrames) : 0, maxLatencyMs);
    reset();
  }
};

// The capture thread's line: every read of a frame, wherever it ran, and the thread's own CPU.
struct CaptureStats {
  CounterSince reads, captureUs, waitUs, readUs, tails, replaced;
  double threadCpu = threadCpuSeconds();
  Clock::time_point since = Clock::now();

  void reset() {
    threadCpu = threadCpuSeconds();
    since = Clock::now();
    for (CounterSince* counter : {&reads, &captureUs, &waitUs, &readUs, &tails, &replaced})
      counter->reset();
  }
  void maybeLog(bool active, const char* readMode, int64_t renderThread) {
    if (!active) {
      reset();
      return;
    }
    double wall = std::chrono::duration<double>(Clock::now() - since).count();
    if (wall < 10) return;
    double count = reads.gained();
    logLine("stats (capture): read %s, reads %.1f/s (tails %.1f/s, replaced requests %.1f/s), "
            "capture %.2f ms (wait %.2f, read %.2f), capture thread %.0f%% CPU, render thread "
            "tid %lld",
            readMode, count / wall, tails.gained() / wall, replaced.gained() / wall,
            count ? captureUs.gained() / 1000 / count : 0,
            count ? waitUs.gained() / 1000 / count : 0, count ? readUs.gained() / 1000 / count : 0,
            (threadCpuSeconds() - threadCpu) / wall * 100, (long long)renderThread);
    reset();
  }
};

// One socket connection. The serve() thread owns the descriptor and the commands; the output
// fields are guarded by outputMutex_, because the encoder threads queue records.
struct Connection {
  int fd = -1;
  uint64_t generation = 0;  // Unique for each connection.
  int role = -1;            // Assigned by the first 'S'; -1 before.
  int slot = -1;            // The consumer slot that the first 'S' took; -1 before.
  // Requested before the first 'S'.
  int requestedRole = kRoleStream;  // A consumer without 'U' is a stream consumer.
  int rotation = 0;
  int canvasWidth = 0, canvasHeight = 0;
  int helloWidth = 0, helloHeight = 0;  // The native size that hello announced.
  std::vector<uint8_t> commands;
  std::deque<OutputRecord> output;
  size_t outputBytes = 0;
  size_t outputOffset = 0;  // Bytes of output.front() already written.
  bool dropUntilKey = false;
  bool keyAfterDrain = false;  // Request a keyframe once the queue drains to half.
  bool stalled = false;
};

// What one consumer encodes, and for which connection. Guarded by encodeMutex_ unless noted.
struct ConsumerSlot {
  int role = kRoleStream;  // The role of the connection that this slot serves.
  std::condition_variable wake;
  std::deque<PendingFrame> pending;
  StreamSettings settings;
  int rotation = 0;                       // The stream's display rotation; the recording keeps 0.
  int canvasWidth = 0, canvasHeight = 0;  // The recording's canvas; 0 until known.
  bool settingsChanged = false;
  bool keyRequested = false;
  uint64_t generation = 0;  // The connection that this slot serves; 0 when none.
  uint64_t postedPts = 0, deliveredPostPts = 0, discardThroughPts = 0; // Pending pixels outrank on-demand reads.
  int announcedWidth = 0, announcedHeight = 0;  // Native size the consumer knows.
  unsigned captureFailures = 0;  // Consecutive NVIDIA read failures; guarded by encodeMutex_.
  // Read by the render thread without encodeMutex_.
  std::atomic<bool> active{false};
  std::atomic<int> fps{kNativeFps};
  std::atomic<bool> keyNeededByOutput{false};
  // The last keyframe's timestamp, from the encoder thread and the encoder's callback.
  std::atomic<uint64_t> lastKeyPts{0};
  FramePacer pacer;  // Post and capture threads, under pacerMutex_.
  uint64_t tailSequence = 0;  // Last tail delivered to this slot, under pacerMutex_.
  // For the stats line: frames queued for this slot, posts that its pacer skipped, frames that
  // found its queue full, delta frames that its output dropped, and its encoded bytes.
  std::atomic<uint64_t> offered{0}, pacerSkipped{0}, queueFull{0}, outputDropped{0},
      encodedBytes{0};
};

class Agent {
 public:
  bool initialize(GumModule* backend, std::string& error);
  void* postTarget() const { return g_.postImpl; }
  bool listen(const std::string& path, std::string& error);
  void serve();
  void onPost(uint32_t handle, bool needLockAndBind);
  void onPostLeft(int64_t enteredNs);

 private:
  void encoderLoop(int slot);
  void captureLoop();
  void capturePost(uint32_t handle, bool needLockAndBind);
  uint64_t rememberTail(uint32_t handle, int64_t postUs,
                        std::array<uint64_t, kMaxConsumers> generations, uint64_t pts);
  std::array<bool, kMaxConsumers> deliver(PendingFrame& pending, const bool (&take)[kMaxConsumers]);
  bool deliverTail(uint32_t handle, int64_t postUs, const bool (&take)[kMaxConsumers], std::array<uint64_t, kMaxConsumers> generations, uint64_t pts);
  std::array<uint64_t, kMaxConsumers> generations();
  void captureTail(LagTail::Request request, int64_t nowUs, std::array<uint64_t, kMaxConsumers> generations = {}, uint64_t pts = 0);
  ReadMode effectiveReadMode() const;
  void chooseCaptureModes();
  std::string sessionOption(const char* file, const char* variable) const;
  bool captureNow(PendingFrame& out, int slot = 0);
  bool readFrame(uint32_t handle, CapturedFrame& out, CaptureError& error,
                 const std::array<uint64_t, kMaxConsumers>& selectedGenerations,
                 const bool (&take)[kMaxConsumers]);
  void accept();
  void readCommands(Connection& connection);
  void assignSlot(Connection& connection, const StreamSettings& settings);
  void flushOutput(Connection& connection);
  void sendUnavailable(Connection& connection);
  void disconnect(uint64_t generation, const char* reason);
  Connection* find(uint64_t generation);
  void sendRecord(uint64_t generation, uint32_t flags, uint32_t width, uint32_t height,
                  uint32_t fps, const uint8_t* payload, size_t length, uint64_t ptsUs = 0,
                  bool droppable = false);
  uint64_t nextPts();
  uint64_t clockUs() const;
  void wake();
  std::string helloJson();

  Gfxstream g_;
  std::unique_ptr<FrameSource> frames_;
#if defined(EXPO_EMULATOR_CAPTURE_NVIDIA)
  // Keep the result and per-role failure counters in read order across post/tail/on-demand.
  std::mutex captureMutex_;
#endif
  Clock::time_point start_ = Clock::now();

  std::atomic<uint64_t> posts_{0}, captured_{0}, skippedLocked_{0}, droppedBusy_{0},
      captureErrors_{0};
  std::mutex postMutex_;  // Serializes concurrent posts and their previous handle.
  std::mutex pacerMutex_;  // Shared by posts and tail reads.
  std::atomic<uint64_t> postUs_{0};  // The render thread's time in the agent, in captured posts.
  std::atomic<uint64_t> wholePostUs_{0};  // The render thread's time in every whole post.
  std::atomic<int64_t> renderThread_{0};  // The thread of the last post.
  // Every read of a frame: the whole capture, its 1x1 wait read (with the probe on, Linux) and
  // its full read (Linux).
  std::atomic<uint64_t> reads_{0}, captureUs_{0}, waitUs_{0}, readUs_{0};

  // How posts read frames, chosen at each consumer's settings (see chooseCaptureModes()).
  std::atomic<ReadMode> readMode_{ReadMode::Auto};
  uint32_t previousHandle_ = 0;  // Lag read; guarded by postMutex_, as previousPostUs_.
  int64_t previousPostUs_ = -1;
  uint64_t previousPts_ = 0;
  std::array<uint64_t, kMaxConsumers> previousGenerations_{}; // Guarded by postMutex_.
  std::array<uint64_t, kMaxConsumers> asyncGenerations_{}, tailGenerations_{};
  uint64_t tailPts_ = 0;
  std::atomic<uint64_t> lagTails_{0};
  // Lag read: what captureLoop() reads next, guarded by asyncMutex_. A request is the newest
  // frame for the roles that took it; the tail is the last post's frame, read once no post
  // came for the LagTail delay.
  std::mutex asyncMutex_;
  std::condition_variable asyncWake_;
  uint32_t asyncHandle_ = 0;
  uint64_t asyncPts_ = 0;
  int64_t asyncPostUs_ = -1;
  bool asyncTake_[kMaxConsumers] = {};
  LagTail tail_;  // Guarded by asyncMutex_, including worker waits.
  std::atomic<uint64_t> asyncReplaced_{0};  // Requests replaced before captureLoop() took them.

  // Encoder thread inputs. Only each slot's encoder thread owns its H264Encoder; the
  // callbacks can take encodeMutex_, so encoder calls and destruction stay outside it.
  std::mutex encodeMutex_;
  ConsumerSlot slots_[kMaxConsumers];
  uint64_t lastPts_ = 0;
  std::mutex ptsMutex_;

  // Socket state. The serve() thread owns the descriptors and changes connections_ under
  // outputMutex_, so encoder threads can find a connection by generation.
  std::string path_;
  int listener_ = -1;
  int socketLock_ = -1;
  int wakePipe_[2] = {-1, -1};
  std::mutex outputMutex_;
  std::vector<std::unique_ptr<Connection>> connections_;
  uint64_t nextGeneration_ = 0;
  std::atomic<bool> outputStalled_{false};
};

Agent* agent = nullptr;
// Set once the socket is bound; removed at a normal emulator exit so consumers
// do not find a socket that nothing serves. A killed emulator leaves it behind;
// consumers and the next agent treat an unanswered socket as gone.
char boundSocketPath[sizeof(sockaddr_un::sun_path)] = {};
char boundRecordingSocketPath[sizeof(sockaddr_un::sun_path)] = {};
dev_t boundSocketDevice = 0;
ino_t boundSocketInode = 0;
void unlinkOwnedSocket(const char* path) {
  struct stat info{};
  if (path[0] && lstat(path, &info) == 0 && S_ISSOCK(info.st_mode) &&
      info.st_dev == boundSocketDevice && info.st_ino == boundSocketInode) unlink(path);
}
void unlinkBoundSocket() {
  unlinkOwnedSocket(boundRecordingSocketPath);
  unlinkOwnedSocket(boundSocketPath);
}

int64_t steadyNs() {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch())
      .count();
}

void onPostEnter(GumInvocationContext* context, gpointer) {
  *GUM_IC_GET_INVOCATION_DATA(context, int64_t) = steadyNs();
  // FrameBuffer::Impl::postImpl(this, handle, callback, needLockAndBind, repaint).
  auto handle = uint32_t(uintptr_t(gum_invocation_context_get_nth_argument(context, 1)));
  bool needLockAndBind = uintptr_t(gum_invocation_context_get_nth_argument(context, 3)) & 0xff;
  agent->onPost(handle, needLockAndBind);
}

void onPostLeave(GumInvocationContext* context, gpointer) {
  agent->onPostLeft(*GUM_IC_GET_INVOCATION_DATA(context, int64_t));
}

bool Agent::initialize(GumModule* backend, std::string& error) {
  error = resolveGfxstream(backend, g_);
  if (!error.empty()) return false;
  frames_ = createFrameSource(g_);
#if defined(__APPLE__)
  if (!g_.gpuEntryPointsAvailable())
    logLine("GPU frame path disabled: renderer symbols are missing; using CPU readback");
#endif
  if (pipe(wakePipe_) != 0) {
    error = "cannot create wake pipe";
    return false;
  }
  fcntl(wakePipe_[0], F_SETFL, O_NONBLOCK);
  fcntl(wakePipe_[1], F_SETFL, O_NONBLOCK);
  fcntl(wakePipe_[0], F_SETFD, FD_CLOEXEC);
  fcntl(wakePipe_[1], F_SETFD, FD_CLOEXEC);
  for (int slot = 0; slot < kMaxConsumers; slot++)
    std::thread([this, slot] {
      guardCallback("encoder stopped", [this, slot] { encoderLoop(slot); });
    }).detach();
  std::thread([this] {
    guardCallback("capture stopped", [this] { captureLoop(); });
  }).detach();
  return true;
}

// The whole post: the agent's part, the renderer's lock and the emulator's own post work.
void Agent::onPostLeft(int64_t enteredNs) {
  wholePostUs_ += uint64_t(std::max<int64_t>(0, steadyNs() - enteredNs) / 1000);
}

void Agent::onPost(uint32_t handle, bool needLockAndBind) {
  // This runs on the renderer's thread, inside its post. An exception that left it would end
  // QEMU, for example a failed allocation for a frame after a fold.
  try {
    capturePost(handle, needLockAndBind);
  } catch (...) {
    captureErrors_++;
  }
}

ReadMode Agent::effectiveReadMode() const {
  ReadMode mode = readMode_.load(std::memory_order_relaxed);
  if (mode != ReadMode::Auto) return mode;
#if defined(__linux__) && !defined(EXPO_EMULATOR_CAPTURE_NVIDIA)
  // @ref LLP 0021#frame-path — on Linux, the render thread does not wait for the read
  // The read of this post's frame waits for the renderer to finish it, and the copy takes
  // several ms. The frame of the post before is finished, so the capture thread reads it.
  return ReadMode::LagAsync;
#else
  // On macOS, the GPU copy takes 0.1 ms, and SwANGLE's CPU read waits for the renderer even
  // for the frame before, so both stay in the post.
  return ReadMode::Post;
#endif
}

// @ref LLP 0023#2026-12-02-stack-integration — accept tail pixels and metadata at the same sequence
// The caller holds asyncMutex_: pixels and their metadata advance as one accepted post.
uint64_t Agent::rememberTail(uint32_t handle, int64_t postUs,
                             std::array<uint64_t, kMaxConsumers> generations, uint64_t pts) {
  uint64_t sequence = tail_.post(handle, postUs);
  if (sequence) {
    tailGenerations_ = generations;
    tailPts_ = pts;
  }
  return sequence;
}

void Agent::capturePost(uint32_t handle, bool needLockAndBind) {
  posts_++;
  renderThread_.store(threadId(), std::memory_order_relaxed);
  bool anyActive = false;
  for (const ConsumerSlot& slot : slots_) anyActive |= slot.active.load(std::memory_order_relaxed);
  if (!anyActive) return;
  if (!needLockAndBind) {
    // @ref LLP 0031#hook-point — the caller already holds the non-recursive FrameBuffer lock
    skippedLocked_++;
    {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      { std::lock_guard<std::mutex> tailGuard(asyncMutex_); tail_.reset(); asyncHandle_ = 0; }
      const uint64_t invalidated = nextPts();
      for (auto& state : slots_) if (state.active) {
        state.pending.clear();
        state.postedPts = state.deliveredPostPts = 0;
        state.discardThroughPts = invalidated;
        state.keyRequested = true;
        state.wake.notify_one();
      }
    }
    return;
  }
  std::array<uint64_t, kMaxConsumers> selectedGenerations{};
  uint64_t selectedPts;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    bool selectedActive = false;
    for (int slot = 0; slot < kMaxConsumers; slot++) if (slots_[slot].active) { selectedGenerations[slot] = slots_[slot].generation; selectedActive = true; }
    if (!selectedActive) return;
    selectedPts = nextPts();
    for (auto& state : slots_) if (state.active) state.postedPts = selectedPts;
  }
  auto entered = Clock::now();
  struct PostTimer {
    std::atomic<uint64_t>& total;
    Clock::time_point entered;
    ~PostTimer() {
      total += uint64_t(
          std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - entered).count());
    }
  } timer{postUs_, entered};
  int64_t elapsedUs =
      std::chrono::duration_cast<std::chrono::microseconds>(entered - start_).count();
  ReadMode mode = effectiveReadMode();
  std::unique_lock<std::mutex> postLock(postMutex_, std::try_to_lock);
  if (!postLock.owns_lock()) {
    droppedBusy_++;
    if (immediateTail(mode) || mode == ReadMode::Lag || mode == ReadMode::LagAsync) {
      {
        std::lock_guard<std::mutex> guard(asyncMutex_);
        rememberTail(handle, elapsedUs, selectedGenerations, selectedPts);
      }
      asyncWake_.notify_one();
    }
    return;
  }
  const bool lag = mode == ReadMode::Lag || mode == ReadMode::LagAsync;
  // @ref LLP 0031#socket-protocol — retain paced-out final posts without resending served roles
  // Serialize immediate posts with their idle retry through delivery, so an older
  // tail cannot overtake a new post or copy a frame an accepted role already got.
  std::unique_lock<std::mutex> immediatePacer(pacerMutex_, std::defer_lock);
  if (immediateTail(mode)) immediatePacer.lock();
  uint32_t readHandle = handle;
  int64_t readPostUs = elapsedUs;
  uint64_t readPts = selectedPts;
  auto readGenerations = selectedGenerations;
  if (lag) {
    // The frame of this post waits for the next post, or for the tail rule in captureLoop().
    readHandle = previousHandle_;
    readPostUs = previousPostUs_;
    previousHandle_ = handle;
    previousPostUs_ = elapsedUs;
    readPts = previousPts_;
    previousPts_ = selectedPts;
    readGenerations = previousGenerations_;
    previousGenerations_ = selectedGenerations;
  }
  // @ref LLP 0028#agent-slots — one copy for every consumer slot that takes the post
  // Each slot paces itself, so the copy runs at the highest rate of the active slots.
  bool take[kMaxConsumers] = {};
  bool anyTaken = false;
  if (readHandle) {
    std::unique_lock<std::mutex> guard(pacerMutex_, std::defer_lock);
    if (!immediatePacer.owns_lock()) guard.lock();
    for (int slot = 0; slot < kMaxConsumers; slot++) {
      ConsumerSlot& state = slots_[slot];
      if (!state.active.load() || (lag && readGenerations[slot] != selectedGenerations[slot])) continue;
      take[slot] = state.pacer.take(elapsedUs, state.fps.load());
      if (!take[slot]) state.pacerSkipped++;
      anyTaken |= take[slot];
    }
  }
  if (anyTaken) {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    anyTaken = false;
    for (int slot = 0; slot < kMaxConsumers; slot++) {
      if (take[slot] && slots_[slot].pending.size() >= kMaxPendingFrames) {
        droppedBusy_++;
        slots_[slot].queueFull++;
        take[slot] = false;
      }
      anyTaken |= take[slot];
    }
  }
  uint64_t postSequence = 0;
  if (lag || immediateTail(mode)) {
    {
      std::lock_guard<std::mutex> guard(asyncMutex_);
      postSequence = rememberTail(handle, elapsedUs, selectedGenerations, selectedPts);
      if (mode == ReadMode::LagAsync && anyTaken) {
        // captureLoop() copies the frame, so the post does not wait for the read. A newer
        // request replaces one that it has not taken, for the roles of both.
        if (asyncHandle_) asyncReplaced_++;
        asyncHandle_ = readHandle;
        asyncPts_ = readPts;
        asyncGenerations_ = readGenerations;
        asyncPostUs_ = readPostUs;
        for (int slot = 0; slot < kMaxConsumers; slot++) asyncTake_[slot] |= take[slot];
      }
    }
    asyncWake_.notify_one();
    if (mode == ReadMode::LagAsync) return;
  }
  if (!anyTaken) return;
  PendingFrame pending;
  pending.ptsUs = readPts;
  pending.generations = readGenerations;
  CaptureError error;
  if (!readFrame(readHandle, pending.frame, error, pending.generations, take)) {
    if (captureErrors_++ % 300 == 0) logLine("frame capture failed: %s", error.message.c_str());
    return;
  }
  pending.postUs = readPostUs;
  captured_++;
  auto queued = deliver(pending, take);
  if (immediatePacer.owns_lock() && postSequence) {
    for (int slot = 0; slot < kMaxConsumers; slot++)
      if (queued[slot]) slots_[slot].tailSequence = postSequence;
  }
}

std::array<uint64_t, kMaxConsumers> Agent::generations() {
  std::lock_guard<std::mutex> guard(encodeMutex_);
  std::array<uint64_t, kMaxConsumers> out{};
  for (int slot = 0; slot < kMaxConsumers; slot++) if (slots_[slot].active) out[slot] = slots_[slot].generation;
  return out;
}

// Queues one captured frame for every active role that took it.
std::array<bool, kMaxConsumers> Agent::deliver(PendingFrame& pending, const bool (&take)[kMaxConsumers]) {
  std::array<bool, kMaxConsumers> queued{};
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    for (int slot = 0; slot < kMaxConsumers; slot++) {
      ConsumerSlot& state = slots_[slot];
      if (!take[slot] || !state.active || state.generation != pending.generations[slot] || pending.ptsUs <= state.discardThroughPts) continue;
      if (state.pending.size() >= kMaxPendingFrames) {
        droppedBusy_++;
        state.queueFull++;
        continue;
      }
      state.pending.push_back(pending);
      state.deliveredPostPts = std::max(state.deliveredPostPts, pending.ptsUs);
      state.offered++;
      queued[slot] = true;
    }
  }
  for (int slot = 0; slot < kMaxConsumers; slot++)
    if (queued[slot]) slots_[slot].wake.notify_one();
  return queued;
}

// The tail rule: no post came after the last one, so no post reads its frame. Every active role
// gets it within its pacing budget, replacing an old pending frame if its queue is full.
bool Agent::deliverTail(uint32_t handle, int64_t postUs, const bool (&take)[kMaxConsumers], std::array<uint64_t, kMaxConsumers> generations, uint64_t pts) {
  PendingFrame pending;
  pending.generations = generations;
  pending.ptsUs = pts;
  CaptureError error;
  if (!readFrame(handle, pending.frame, error, pending.generations, take)) {
    if (captureErrors_++ % 300 == 0) logLine("tail capture failed: %s", error.message.c_str());
    return false;
  }
  captured_++;
  pending.postUs = postUs;
  lagTails_++;
  bool queued[kMaxConsumers] = {};
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    for (int slot = 0; slot < kMaxConsumers; slot++) {
      ConsumerSlot& state = slots_[slot];
      if (!take[slot] || !state.active || state.generation != pending.generations[slot] || pending.ptsUs <= state.discardThroughPts) continue;
      if (state.pending.size() >= kMaxPendingFrames) {
        state.pending.pop_front();
        state.queueFull++;
      }
      state.pending.push_back(pending);
      state.deliveredPostPts = std::max(state.deliveredPostPts, pending.ptsUs);
      state.offered++;
      queued[slot] = true;
    }
  }
  for (int slot = 0; slot < kMaxConsumers; slot++)
    if (queued[slot]) slots_[slot].wake.notify_one();
  return true;
}

// A paced-out post still owns an idle deadline. Lag reads use this same
// scheduling, but keep the expensive CPU read outside the post's pacer lock.
void Agent::captureTail(LagTail::Request request, int64_t nowUs, std::array<uint64_t, kMaxConsumers> selectedGenerations, uint64_t pts) {
  if (!pts) { pts = nextPts(); selectedGenerations = generations(); }
  ReadMode mode = effectiveReadMode();
  if (mode != ReadMode::Lag && mode != ReadMode::LagAsync && !immediateTail(mode)) return;
  bool take[kMaxConsumers] = {};
  bool anyTaken = false;
  std::unique_lock<std::mutex> pacerGuard(pacerMutex_);
  {
    std::lock_guard<std::mutex> tailGuard(asyncMutex_);
    for (int slot = 0; slot < kMaxConsumers; slot++) {
      ConsumerSlot& state = slots_[slot];
      if (!state.active || state.tailSequence == request.sequence) continue;
      take[slot] = tail_.pace(request, state.pacer, nowUs, state.fps.load());
      anyTaken |= take[slot];
    }
  }
  if (!immediateTail(mode)) pacerGuard.unlock();
  if (!anyTaken) return;
  if (!deliverTail(request.handle, request.postUs, take, selectedGenerations, pts)) {
    std::lock_guard<std::mutex> tailGuard(asyncMutex_);
    tail_.retry(request, int64_t(clockUs()));
    return;
  }
  if (!pacerGuard.owns_lock()) pacerGuard.lock();
  for (int slot = 0; slot < kMaxConsumers; slot++)
    if (take[slot]) slots_[slot].tailSequence = request.sequence;
}

// Lag read: copies the frame of the post before on its own thread (lag + async), and the last
// post's frame by the tail rule (lag and lag + async). One read serves every role that took the
// frame. The frame source serializes reads, and the renderer's read takes the FrameBuffer lock
// itself.
void Agent::captureLoop() {
  nameThread("expo-cap-read");
  CaptureStats stats;
  stats.reads.counter = &reads_;
  stats.captureUs.counter = &captureUs_;
  stats.waitUs.counter = &waitUs_;
  stats.readUs.counter = &readUs_;
  stats.tails.counter = &lagTails_;
  stats.replaced.counter = &asyncReplaced_;
  stats.reset();
  for (;;) {
    uint32_t handle = 0;
    uint64_t ptsUs = 0;
    std::array<uint64_t, kMaxConsumers> selectedGenerations{};
    int64_t postUs = -1;
    bool take[kMaxConsumers] = {};
    std::optional<LagTail::Request> tail;
    {
      // Wakes at least every second for the stats line.
      auto statsAt = Clock::now() + std::chrono::seconds(1);
      std::unique_lock<std::mutex> lock(asyncMutex_);
      for (;;) {
        auto now = Clock::now();
        tail = tail_.takeIfDue(std::chrono::duration_cast<std::chrono::microseconds>(
                                  now - start_).count());
        if (tail) {
          handle = tail->handle;
          postUs = tail->postUs;
          ptsUs = tailPts_;
          selectedGenerations = tailGenerations_;
          asyncHandle_ = 0;
          for (bool& slot : asyncTake_) slot = false;
          break;
        }
        if (asyncHandle_) {
          handle = asyncHandle_;
          ptsUs = asyncPts_;
          selectedGenerations = asyncGenerations_;
          postUs = asyncPostUs_;
          for (int slot = 0; slot < kMaxConsumers; slot++) {
            take[slot] = asyncTake_[slot];
            asyncTake_[slot] = false;
          }
          asyncHandle_ = 0;
          break;
        }
        auto wakeAt = statsAt;
        if (tail_.pending())
          wakeAt = std::min(wakeAt, start_ + std::chrono::microseconds(tail_.dueUs()));
        if (now >= statsAt) break;
        asyncWake_.wait_until(lock, wakeAt);
      }
    }
    const auto retryTail = [&] {
      if (!tail) return;
      std::lock_guard<std::mutex> guard(asyncMutex_);
      tail_.retry(*tail, int64_t(clockUs()));
    };
    try {
      bool anyActive = false;
      for (const ConsumerSlot& slot : slots_) anyActive |= slot.active.load();
      stats.maybeLog(anyActive, readModeName(effectiveReadMode()), renderThread_.load());
      if (!anyActive || (!handle && !tail)) continue;
      if (tail) {
        captureTail(*tail, int64_t(clockUs()), selectedGenerations, ptsUs);
        continue;
      }
      PendingFrame pending;
      pending.generations = selectedGenerations;
      CaptureError error;
      if (!readFrame(handle, pending.frame, error, pending.generations, take)) {
        if (captureErrors_++ % 300 == 0) logLine("frame capture failed: %s", error.message.c_str());
        continue;
      }
      pending.ptsUs = ptsUs;
      pending.postUs = postUs;
      captured_++;
      deliver(pending, take);
    } catch (...) {
      // An exception must not leave this thread: std::terminate would end QEMU.
      captureErrors_++;
      retryTail();
    }
  }
}

uint64_t Agent::clockUs() const {
  return uint64_t(
      std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - start_).count());
}

uint64_t Agent::nextPts() {
  std::lock_guard<std::mutex> guard(ptsMutex_);
  lastPts_ = std::max(clockUs(), lastPts_ + 1);
  return lastPts_;
}

// Reads a frame and counts it for the capture stats line.
bool Agent::readFrame(uint32_t handle, CapturedFrame& out, CaptureError& error,
                      const std::array<uint64_t, kMaxConsumers>& selectedGenerations,
                      const bool (&take)[kMaxConsumers]) {
#if defined(EXPO_EMULATOR_CAPTURE_NVIDIA)
  std::unique_lock<std::mutex> captureGuard(captureMutex_);
#endif
  const bool captured = frames_->capture(handle, out, error);
#if defined(EXPO_EMULATOR_CAPTURE_NVIDIA)
  // @ref LLP 0021#nvidia-integration — persistent source failures reach each affected consumer
  struct FailedCapture {
    uint64_t generation;
    uint32_t width, height, fps;
  };
  std::vector<FailedCapture> failed;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    for (int role = 0; role < kMaxConsumers; role++) {
      ConsumerSlot& state = slots_[role];
      if (!take[role] || !state.active || state.generation != selectedGenerations[role]) continue;
      if (captured) state.captureFailures = 0;
      else if (error.kind != CaptureFailure::Transient &&
               (error.kind == CaptureFailure::Terminal || ++state.captureFailures >= 30)) {
        state.active = false;
        state.pending.clear();
        state.keyRequested = false;
        state.keyNeededByOutput = false;
        state.settingsChanged = true; // Wake the encoder to release its session.
        // Configured records are sized even on failure. Keep the recording's
        // canvas (when known), and valid fallback dimensions before its first copy.
        const bool recording = state.role == kRoleRecording;
        failed.push_back({state.generation,
          uint32_t(std::clamp(recording ? state.canvasWidth : state.announcedWidth, 2, kMaxEdge)),
          uint32_t(std::clamp(recording ? state.canvasHeight : state.announcedHeight, 2, kMaxEdge)),
          uint32_t(std::clamp(state.settings.fps, 1, kMaxFps))});
        state.wake.notify_one();
      }
    }
  }
  captureGuard.unlock();
  for (const auto& failure : failed) {
    const std::string details = "{\"encoderError\":\"NVIDIA frame capture failed: " +
                                jsonEscape(error.message) + "\",\"errorSource\":\"capture\"}";
    sendRecord(failure.generation, kConfigured, failure.width, failure.height, failure.fps,
               reinterpret_cast<const uint8_t*>(details.data()), details.size());
  }
#else
  (void)selectedGenerations;
  (void)take;
#endif
  if (!captured) return false;
  reads_++;
  captureUs_ += uint64_t(out.captureMs * 1000);
  waitUs_ += uint64_t(out.waitMs * 1000);
  readUs_ += uint64_t(out.readMs * 1000);
  return true;
}

bool Agent::captureNow(PendingFrame& out, int slot) {
  uint32_t handle;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    const ConsumerSlot& requested = slots_[slot];
    if (requested.postedPts > requested.deliveredPostPts) return false;
    for (const ConsumerSlot& state : slots_) if (!state.pending.empty()) return false;
    out.ptsUs = nextPts();
    for (int slot = 0; slot < kMaxConsumers; slot++) if (slots_[slot].active) out.generations[slot] = slots_[slot].generation;
  }
  handle = lastPostedHandle(g_); // May wait for the renderer; encodeMutex_ must be free.
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    const ConsumerSlot& requested = slots_[slot];
    if (!requested.active || requested.generation != out.generations[slot] ||
        requested.postedPts > requested.deliveredPostPts || requested.postedPts > out.ptsUs ||
        out.ptsUs <= requested.discardThroughPts)
      return false;
    for (const auto& state : slots_) if (!state.pending.empty()) return false;
  }
  if (!handle) return false;
  CaptureError error;
  bool take[kMaxConsumers] = {};
  take[slot] = true; // An on-demand copy belongs only to the requesting encoder.
  if (!readFrame(handle, out.frame, error, out.generations, take)) {
    if (captureErrors_++ % 300 == 0) logLine("on-demand capture failed: %s", error.message.c_str());
    return false;
  }
  captured_++;
  return true;
}

std::string configuredJson(int role, const CapturedFrame& frame, const H264Encoder& encoder,
                           int rotation, const Rect* contentRect, uint64_t fromPts) {
  std::string details = std::string("{\"role\":\"") + roleName(role) + "\",\"framePath\":\"" +
                        framePathName(frame.path) + "\",\"hardwareEncoder\":" +
                        (encoder.hardware() ? "true" : "false") + ",\"encoder\":\"" +
                        jsonEscape(encoder.encoderId()) +
                        "\",\"rotation\":" + std::to_string(rotation);
  if (contentRect) {
    // Where the native frame sits on the recording canvas, from the frame at fromPts on.
    details += ",\"contentRect\":{\"x\":" + std::to_string(contentRect->x) +
               ",\"y\":" + std::to_string(contentRect->y) +
               ",\"width\":" + std::to_string(contentRect->width) +
               ",\"height\":" + std::to_string(contentRect->height) +
               "},\"fromPts\":" + std::to_string(fromPts);
  }
  return details + "}";
}

void Agent::encoderLoop(int slot) {
  ConsumerSlot& state = slots_[slot];
  // The slot's role comes with each consumer, so it is read with the consumer's settings.
  int role = kRoleStream;
  bool recording = false;
  char threadName[16];
  snprintf(threadName, sizeof(threadName), "expo-enc-%d", slot);
  nameThread(threadName);
  // Owned by this thread alone. Resetting it waits for its VideoToolbox
  // callbacks, so never reset it while holding encodeMutex_.
  std::unique_ptr<H264Encoder> encoder;
  EncoderStats stats;
  uint64_t encoderGeneration = 0;
  int encoderNativeWidth = 0, encoderNativeHeight = 0;
  int encoderWidth = 0, encoderHeight = 0;
  auto lastFrameAt = Clock::now() - std::chrono::hours(1);
  uint64_t lastEncodedPts = 0;
  std::string lastConfigureError;
  stats.posts.counter = &posts_;
  stats.postUs.counter = &postUs_;
  stats.wholePostUs.counter = &wholePostUs_;
  stats.offered.counter = &state.offered;
  stats.pacerSkipped.counter = &state.pacerSkipped;
  stats.queueFull.counter = &state.queueFull;
  stats.outputDropped.counter = &state.outputDropped;
  stats.encodedBytes.counter = &state.encodedBytes;
  stats.reset();
  for (;;) {
    try {
      PendingFrame pending;
      bool havePending = false, configure = false, forceKey = false, active = false;
      StreamSettings settings;
      int rotation = 0, canvasWidth = 0, canvasHeight = 0;
      uint64_t generation;
      int announcedWidth, announcedHeight;
      {
        std::unique_lock<std::mutex> lock(encodeMutex_);
        waitForEncoderWork(state.wake, lock, state.keyRequested, state.keyNeededByOutput,
                           [&] { return !state.pending.empty() || state.settingsChanged; });
        active = state.active;
        generation = state.generation;
        role = state.role;
        recording = role == kRoleRecording;
        configure = state.settingsChanged;
        state.settingsChanged = false;
        settings = state.settings;
        rotation = state.rotation;
        canvasWidth = state.canvasWidth;
        canvasHeight = state.canvasHeight;
        while (!state.pending.empty()) {  // Keep only the newest frame.
          if (havePending) stats.superseded++;
          if (!havePending || state.pending.front().ptsUs > pending.ptsUs)
            pending = std::move(state.pending.front());
          state.pending.pop_front();
          havePending = true;
        }
        forceKey = state.keyNeededByOutput.exchange(false) || state.keyRequested;
        state.keyRequested = false;
        announcedWidth = state.announcedWidth;
        announcedHeight = state.announcedHeight;
      }
      if (!active || generation != encoderGeneration || configure) {
        encoder.reset();  // Waits for packets of the old session.
        encoderGeneration = generation;
        lastConfigureError.clear();
      }
      if (!active) continue;
      if (!havePending && (forceKey || !encoder) &&
          Clock::now() - lastFrameAt >= kIdleKeyFrameDelay) {
        // A static screen posts nothing; capture the last posted frame instead.
        havePending = captureNow(pending, slot);
      }
      if (!havePending) {
        if (forceKey || !encoder) {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          state.keyRequested = true;  // Retry once a frame is available.
        }
        continue;
      }
      // A frame that a post or the capture thread captured while this thread captured a newer
      // one on demand is older than the last encoded frame; consumers need increasing timestamps.
      {
        std::lock_guard<std::mutex> guard(encodeMutex_);
        if (!state.active || state.generation != generation || pending.generations[slot] != generation ||
            pending.ptsUs <= state.discardThroughPts) continue;
      }
      if (pending.ptsUs <= lastEncodedPts) {
        stats.stale++;
        if (forceKey) {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          state.keyRequested = true;  // For the next frame.
        }
        continue;
      }
      lastFrameAt = Clock::now();
      bool resized =
          pending.frame.width != encoderNativeWidth || pending.frame.height != encoderNativeHeight;
      // The stream follows the native size. The recording keeps its canvas and places each
      // frame on it, so a fold does not change its size or its encoder.
      if (!encoder || (resized && !recording)) {
        encoder.reset();
        int width, height;
        if (recording) {
          if (canvasWidth == 0) {
            // A recording consumer without 'C' gets the first frame's size as its canvas.
            std::tie(canvasWidth, canvasHeight) =
                streamSize(pending.frame.width, pending.frame.height, settings.maxSize);
            std::lock_guard<std::mutex> guard(encodeMutex_);
            if (generation == state.generation) {
              state.canvasWidth = canvasWidth;
              state.canvasHeight = canvasHeight;
            }
          }
          width = canvasWidth;
          height = canvasHeight;
          rotation = 0;  // The recording keeps the panel orientation.
        } else {
          auto [uprightWidth, uprightHeight] =
              uprightSize(pending.frame.width, pending.frame.height, rotation);
          std::tie(width, height) = streamSize(uprightWidth, uprightHeight, settings.maxSize);
        }
        uint32_t fps = uint32_t(settings.fps);
        state.lastKeyPts = 0;
        auto next = createH264Encoder(
            [this, &state, generation, width = uint32_t(width), height = uint32_t(height),
             fps](EncodedPacket&& packet) {
              if (packet.key) {
                uint64_t previous = state.lastKeyPts.load();
                while (packet.ptsUs > previous &&
                       !state.lastKeyPts.compare_exchange_weak(previous, packet.ptsUs)) {
                }
              }
              state.encodedBytes += packet.data.size();
              sendRecord(generation, packet.key ? kKeyFrame : kFrame, width, height, fps,
                         packet.data.data(), packet.data.size(), packet.ptsUs, !packet.key);
            },
            [this, &state, generation](const std::string& message) {
              logLine("%s", message.c_str());
              {
                std::lock_guard<std::mutex> guard(encodeMutex_);
                if (!state.active || state.generation != generation) return;
                state.keyNeededByOutput = true;
              }
              state.wake.notify_one();
            });
        EncoderConfig config;
        config.width = width;
        config.height = height;
        config.fps = settings.fps;
        config.bitRate = settings.bitRate;
        config.rotation = rotation;
        config.keyFrameIntervalSeconds =
            recording ? kRecordingKeyFrameIntervalSeconds : kStreamKeyFrameIntervalSeconds;
        config.letterbox = recording;
        std::string error;
        if (!next->configure(config, error)) {
          // @ref LLP 0021#nvidia-integration — report once per error and settings/connection attempt
          if (error != lastConfigureError) {
#if defined(EXPO_EMULATOR_CAPTURE_NVIDIA)
            std::string details = "{\"encoderError\":\"" + jsonEscape(error) + "\"}";
            sendRecord(generation, kConfigured, uint32_t(width), uint32_t(height), fps,
                       reinterpret_cast<const uint8_t*>(details.data()), details.size());
#endif
            logLine("%s", error.c_str());
            lastConfigureError = error;
          }
          std::this_thread::sleep_for(std::chrono::milliseconds(200));
          continue;
        }
        lastConfigureError.clear();
        encoder = std::move(next);
        encoderWidth = width;
        encoderHeight = height;
        encoderNativeWidth = encoderNativeHeight = 0;  // Announce the native size below.
        resized = true;
        stats.reset();
        logLine("%s %d: encoding %dx%d@%d at rotation %d, %s encoder %s", roleName(role), slot,
                width,
                height, settings.fps, rotation, encoder->hardware() ? "hardware" : "software",
                encoder->encoderId().c_str());
      }
      if (resized) {
        uint32_t fps = uint32_t(settings.fps);
        if (pending.frame.width != announcedWidth || pending.frame.height != announcedHeight) {
          {
            std::lock_guard<std::mutex> guard(encodeMutex_);
            if (generation == state.generation) {
              state.announcedWidth = pending.frame.width;
              state.announcedHeight = pending.frame.height;
            }
          }
          sendRecord(generation, kResized, uint32_t(pending.frame.width),
                     uint32_t(pending.frame.height), fps, nullptr, 0);
        }
        Rect placement;
        if (recording)
          placement =
              placeOnCanvas(pending.frame.width, pending.frame.height, encoderWidth, encoderHeight);
        std::string details =
            configuredJson(role, pending.frame, *encoder, recording ? 0 : rotation,
                           recording ? &placement : nullptr, pending.ptsUs);
        sendRecord(generation, kConfigured, uint32_t(encoderWidth), uint32_t(encoderHeight), fps,
                   reinterpret_cast<const uint8_t*>(details.data()), details.size());
        logLine("%s %d: %dx%d native, %s frames", roleName(role), slot, pending.frame.width,
                pending.frame.height, framePathName(pending.frame.path));
        encoderNativeWidth = pending.frame.width;
        encoderNativeHeight = pending.frame.height;
        forceKey = true;  // A resized and a configured record are followed by an IDR.
      }
      if (recording && !forceKey) {
        // gfxstream posts only when the screen changes, so a count of frames does not bound
        // the time between keyframes; the timestamps do. Half a frame allows for jitter.
        uint64_t interval = uint64_t(kRecordingKeyFrameIntervalSeconds) * 1'000'000 -
                            uint64_t(500'000 / std::max(1, settings.fps));
        forceKey = pending.ptsUs - state.lastKeyPts.load() >= interval;
      }
      if (forceKey) state.lastKeyPts = pending.ptsUs;
      std::string error;
      auto encodeStart = Clock::now();
      bool encoded = encoder->encode(pending.frame, pending.ptsUs, forceKey, error);
      lastEncodedPts = pending.ptsUs;
      auto encodeEnd = Clock::now();
      stats.record(role, slot, pending.frame,
                   std::chrono::duration<double, std::milli>(encodeEnd - encodeStart).count(),
                   encoder->lastConvertMs(),
                   pending.postUs < 0 ? -1
                                      : std::chrono::duration<double, std::milli>(
                                            encodeEnd - (start_ + std::chrono::microseconds(
                                                                      pending.postUs)))
                                            .count());
      pending.frame.pixels = FramePixels();  // Back to the frame source's pool.
      if (!encoded) {
        logLine("%s", error.c_str());
        if (forceKey) {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          state.keyRequested = true;
        }
      }
    } catch (const std::exception& error) {
      // An exception must not leave this thread: std::terminate would end QEMU.
      logLine("%s %d encoder error: %s", roleName(role), slot, error.what());
      encoder.reset();
      std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
  }
}

Connection* Agent::find(uint64_t generation) {
  for (auto& connection : connections_)
    if (connection->generation == generation) return connection.get();
  return nullptr;
}

void Agent::sendRecord(uint64_t generation, uint32_t flags, uint32_t width, uint32_t height,
                       uint32_t fps, const uint8_t* payload, size_t length, uint64_t ptsUs,
                       bool droppable) {
  if (length > kMaxPayloadBytes) {
    int requestSlot = -1;
    {
      std::lock_guard<std::mutex> guard(outputMutex_);
      Connection* connection = find(generation);
      if (!connection) return;
      if (flags == kKeyFrame || flags == kFrame) {
        int role = connection->role < 0 ? kRoleStream : connection->role;
        connection->dropUntilKey = true;
        connection->keyAfterDrain = connection->outputBytes > kMaxQueuedOutputBytes[role] / 2;
        if (!connection->keyAfterDrain) requestSlot = connection->slot;
      }
    }
    if (requestSlot >= 0) {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      if (slots_[requestSlot].generation == generation) {
        slots_[requestSlot].keyNeededByOutput = true;
        slots_[requestSlot].wake.notify_one();
      }
    }
    logLine("dropping an oversized %zu byte record", length);
    return;
  }
  OutputRecord record;
  record.droppable = droppable;
  record.bytes.resize(kHeaderBytes + length);
  encodeHeader(record.bytes.data(), uint32_t(length), ptsUs, flags, width, height, fps);
  if (length) memcpy(record.bytes.data() + kHeaderBytes, payload, length);
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    Connection* connection = find(generation);
    if (!connection) return;
    int role = connection->role < 0 ? kRoleStream : connection->role;
    // Only frames are droppable, and only a consumer with a slot gets frames.
    std::atomic<uint64_t>* dropped =
        connection->slot >= 0 ? &slots_[connection->slot].outputDropped : nullptr;
    if (flags == kKeyFrame) connection->dropUntilKey = connection->keyAfterDrain = false;
    if (droppable && connection->dropUntilKey) {
      if (dropped) (*dropped)++;
      return;
    }
    if (droppable &&
        connection->outputBytes + record.bytes.size() > kMaxQueuedOutputBytes[role]) {
      // The consumer is behind: drop delta frames until the next keyframe, and ask for it
      // only once the queue drains, so a consumer that stopped reading gets no keyframes.
      connection->dropUntilKey = connection->keyAfterDrain = true;
      if (dropped) (*dropped)++;
      return;
    }
    if (connection->outputBytes + record.bytes.size() > kMaxBufferedOutputBytes[role]) {
      connection->stalled = true;
      outputStalled_ = true;  // serve() closes the consumer.
    } else {
      connection->outputBytes += record.bytes.size();
      connection->output.push_back(std::move(record));
    }
  }
  wake();
}

void Agent::wake() {
  uint8_t byte = 1;
  // A full pipe already holds a wake-up, so a failed write needs no handling.
  if (write(wakePipe_[1], &byte, 1) < 0) return;
}

std::string Agent::helloJson() {
  // @ref LLP 0023#recording-source-in-serve-emu — hello's clock follows blocking encoder setup
  const std::string encoderError = h264EncoderProblem();
  // posts counts every display post since the agent started, with or without a
  // consumer, so two hellos give the renderer's frame rate without capture. clockUs is the
  // agent's timestamp clock now, so a consumer can place frame timestamps on its own clock.
  std::string hello =
      std::string("{\"protocol\":") + std::to_string(kProtocolVersion) + ",\"version\":\"" +
      EXPO_EMULATOR_CAPTURE_VERSION + "\",\"platform\":\"" + kPlatform + "\",\"gpuAvailable\":" +
      (g_.gpuEntryPointsAvailable() && !frames_->gpuUnavailable() ? "true" : "false") +
      ",\"renderer\":\"" + jsonEscape(g_.path) + "\",\"posts\":" + std::to_string(posts_.load()) +
      ",\"clockUs\":" + std::to_string(clockUs()) +
      ",\"maxConsumers\":" + std::to_string(kMaxConsumers);
  // A consumer that sees encoderError stops: no session can start until the host has the
  // encoder (on Linux, x264 build 165).
  if (!encoderError.empty()) hello += ",\"encoderError\":\"" + jsonEscape(encoderError) + "\"";
  return hello + "}";
}

bool Agent::listen(const std::string& path, std::string& error) {
  sockaddr_un address{};
  address.sun_family = AF_UNIX;
  if (path.empty() || path[0] != '/' || path.size() >= sizeof(address.sun_path)) {
    error = "socket path must be absolute and shorter than " +
            std::to_string(sizeof(address.sun_path)) + " bytes";
    return false;
  }
  snprintf(address.sun_path, sizeof(address.sun_path), "%s", path.c_str());
  std::string directory = path.substr(0, path.rfind('/'));
  if (!directory.empty()) {
    // @ref LLP 0031#loading — the socket directory must belong to this user alone
    // On a shared /tmp, another user could otherwise create the directory first and replace
    // the socket.
    mkdir(directory.c_str(), 0700);
    struct stat info {};
    if (lstat(directory.c_str(), &info) != 0 || !S_ISDIR(info.st_mode) ||
        info.st_uid != geteuid() || (info.st_mode & 077) != 0) {
      error = directory + " must be a directory that only this user can access (mode 0700)";
      return false;
    }
  }
  // Refuse a socket that another live agent serves. A lock next to the socket, held for the
  // agent's lifetime, says so without a connection, which the live agent would take for a new
  // consumer that replaces its current one.
  std::string lockPath = path + ".lock";
  int lock = open(lockPath.c_str(), O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (lock < 0) {
    error = "cannot open " + lockPath + ": " + strerror(errno);
    return false;
  }
  if (flock(lock, LOCK_EX | LOCK_NB) != 0) {
    close(lock);
    error = "another capture agent already serves " + path;
    return false;
  }
  socketLock_ = lock;  // Released when the process exits.
  const std::string recordingPath = recordingSocketPath(path);
  struct stat previous{}, alias{};
  // Only an alias of this old socket is ours to remove; preserve every other collision.
  if (lstat(path.c_str(), &previous) == 0 && S_ISSOCK(previous.st_mode) &&
      previous.st_uid == geteuid() && lstat(recordingPath.c_str(), &alias) == 0 &&
      S_ISSOCK(alias.st_mode) && alias.st_dev == previous.st_dev && alias.st_ino == previous.st_ino)
    unlink(recordingPath.c_str());
  unlink(path.c_str());
  listener_ = socket(AF_UNIX, SOCK_STREAM, 0);
  if (listener_ < 0 || bind(listener_, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0 ||
      chmod(path.c_str(), 0600) != 0 || ::listen(listener_, 4) != 0) {
    error = std::string("cannot listen on ") + path + ": " + strerror(errno);
    if (listener_ >= 0) close(listener_);
    listener_ = -1;
    return false;
  }
  fcntl(listener_, F_SETFD, FD_CLOEXEC);
  // A hard link binds the advertisement to this socket inode. A stale alias cannot
  // point at a later legacy agent that reuses the primary pathname.
  struct stat bound{};
  if (lstat(path.c_str(), &bound) == 0) {
    boundSocketDevice = bound.st_dev;
    boundSocketInode = bound.st_ino;
  }
  boundRecordingSocketPath[0] = 0;
  if (link(path.c_str(), recordingPath.c_str()) == 0)
    snprintf(boundRecordingSocketPath, sizeof(boundRecordingSocketPath), "%s", recordingPath.c_str());
  else
    logLine("recording socket unavailable: %s", strerror(errno));
  fcntl(listener_, F_SETFL, O_NONBLOCK);
  path_ = path;
  snprintf(boundSocketPath, sizeof(boundSocketPath), "%s", path.c_str());
  atexit(unlinkBoundSocket);
  return true;
}

void Agent::serve() {
  std::vector<pollfd> fds;
  std::vector<uint64_t> generations;
  for (;;) {
    try {
      fds.clear();
      generations.clear();
      fds.push_back({listener_, POLLIN, 0});
      fds.push_back({wakePipe_[0], POLLIN, 0});
      {
        std::lock_guard<std::mutex> guard(outputMutex_);
        for (auto& connection : connections_) {
          fds.push_back({connection->fd,
                         short(POLLIN | (connection->output.empty() ? 0 : POLLOUT)), 0});
          generations.push_back(connection->generation);
        }
      }
      if (poll(fds.data(), nfds_t(fds.size()), 1000) < 0) {
        if (errno == EINTR) continue;
        logLine("poll failed: %s", strerror(errno));
        return;
      }
      if (fds[1].revents) {
        uint8_t drain[64];
        while (read(wakePipe_[0], drain, sizeof(drain)) > 0) {
        }
      }
      if (outputStalled_.exchange(false)) {
        std::vector<uint64_t> stalled;
        {
          std::lock_guard<std::mutex> guard(outputMutex_);
          for (auto& connection : connections_)
            if (connection->stalled) stalled.push_back(connection->generation);
        }
        for (uint64_t generation : stalled) disconnect(generation, "consumer stopped reading");
      }
      if (fds[0].revents & POLLIN) accept();
      for (size_t index = 0; index < generations.size(); index++) {
        Connection* connection = find(generations[index]);
        if (!connection) continue;  // Replaced or closed meanwhile.
        short revents = fds[index + 2].revents;
        if (revents & (POLLERR | POLLNVAL)) {
          disconnect(connection->generation, "socket error");
          continue;
        }
        if (revents & (POLLIN | POLLHUP)) {
          readCommands(*connection);
          connection = find(generations[index]);
          if (!connection) continue;
        }
        flushOutput(*connection);
      }
    } catch (const std::exception& error) {
      // An exception must not leave this thread either: std::terminate would end QEMU.
      logLine("socket error: %s", error.what());
      std::vector<uint64_t> all;
      {
        std::lock_guard<std::mutex> guard(outputMutex_);
        for (auto& connection : connections_) all.push_back(connection->generation);
      }
      for (uint64_t generation : all) disconnect(generation, "agent error");
    }
  }
}

void Agent::accept() {
  int next = ::accept(listener_, nullptr, nullptr);
  if (next < 0) return;
  // A connection takes a slot only with its first 'S', so a connection that never sends it
  // holds no slot. Keep a few of them; the oldest goes first.
  if (connections_.size() >= kMaxConnections) {
    uint64_t oldest = 0;
    for (auto& connection : connections_) {
      if (connection->role < 0) {
        oldest = connection->generation;
        break;
      }
    }
    if (oldest) disconnect(oldest, "too many consumers without settings");
  }
  fcntl(next, F_SETFD, FD_CLOEXEC);
  fcntl(next, F_SETFL, O_NONBLOCK);
  int size = kSocketBufferBytes;
#if defined(SO_NOSIGPIPE)
  int one = 1;
  setsockopt(next, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
  setsockopt(next, SOL_SOCKET, SO_SNDBUF, &size, sizeof(size));
  auto connection = std::make_unique<Connection>();
  connection->fd = next;
  int width = 0, height = 0;
  void* fb = g_.getFB();
  if (!fb || !colorBufferSize(g_, lastPostedHandle(g_), width, height)) {
    width = fb ? g_.frameBufferWidth(fb) : 0;
    height = fb ? g_.frameBufferHeight(fb) : 0;
  }
  connection->helloWidth = width;
  connection->helloHeight = height;
  uint64_t generation;
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    generation = connection->generation = ++nextGeneration_;
    connections_.push_back(std::move(connection));
  }
  std::string hello = helloJson();
  sendRecord(generation, kHello, uint32_t(width), uint32_t(height), kNativeFps,
             reinterpret_cast<const uint8_t*>(hello.data()), hello.size());
  logLine("consumer connected; native %dx%d", width, height);
}

// @ref LLP 0028#agent-slots — every consumer gets its own slot, up to kMaxConsumers
// A consumer takes a free slot with its own encoder; no consumer replaces another. When every
// slot is taken, the new consumer learns that capture is unavailable and closes, and the
// consumers that hold the slots go on.
void Agent::assignSlot(Connection& connection, const StreamSettings& settings) {
  const int role = connection.requestedRole;
  const uint64_t generation = connection.generation;
  auto freeSlot = [this] {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    for (int slot = 0; slot < kMaxConsumers; slot++)
      if (slots_[slot].generation == 0) return slot;
    return -1;
  };
  int slot = freeSlot();
  if (slot < 0) {
    // A close behind a final command must release its slot before this reconnect, so a
    // consumer that reconnects at the limit is not refused because of its own old connection.
    std::vector<uint64_t> holders;
    {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      for (const ConsumerSlot& state : slots_)
        if (state.generation != generation) holders.push_back(state.generation);
    }
    for (uint64_t holder : holders)
      for (int batch = 0; batch < 2; batch++) {
        Connection* old = find(holder);
        if (!old) break;
        readCommands(*old);
      }
    slot = freeSlot();
  }
  if (slot < 0) {
    sendUnavailable(connection);
    disconnect(generation, "every capture consumer slot is in use");
    return;
  }
  Connection* self = find(generation);
  if (!self) return;
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    self->role = role;
    self->slot = slot;
  }
  ConsumerSlot& state = slots_[slot];
  {
    // A new consumer starts with its own pacing and tail state. The slot is not active yet, so
    // no post or tail read uses them meanwhile.
    std::lock_guard<std::mutex> guard(pacerMutex_);
    state.pacer = FramePacer();
    state.tailSequence = 0;
  }
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    state.role = role;
    state.generation = generation;
    state.settings = settings;
    state.captureFailures = 0;
    state.rotation = role == kRoleStream ? self->rotation : 0;
    state.canvasWidth = role == kRoleRecording ? self->canvasWidth : 0;
    state.canvasHeight = role == kRoleRecording ? self->canvasHeight : 0;
    state.announcedWidth = self->helloWidth;
    state.announcedHeight = self->helloHeight;
    state.pending.clear();
    state.postedPts = state.deliveredPostPts = 0;
    state.settingsChanged = true;
    state.keyRequested = true;
    state.keyNeededByOutput = false;
    state.fps = settings.fps;
    state.active = true;
  }
  state.wake.notify_one();
  logLine("consumer %d is a %s", slot, roleName(role));
}

void Agent::readCommands(Connection& connection) {
  const uint64_t generation = connection.generation;
  {
    ssize_t n = readCommandBatch(connection.fd, connection.commands);
    if (n == 0) {
      disconnect(generation, "consumer closed the socket");
      return;
    }
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return;
      disconnect(generation, "read failed");
      return;
    }
  }
  std::vector<uint8_t>& commands = connection.commands;
  while (!commands.empty()) {
    const int role = connection.role;
    ConsumerSlot* state = connection.slot >= 0 ? &slots_[connection.slot] : nullptr;
    if (commands[0] == kCommandKeyFrame) {
      commands.erase(commands.begin());
      if (state) {
        {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          state->keyRequested = true;
        }
        state->wake.notify_one();
      }
      continue;
    }
    if (commands[0] == kCommandRotation) {
      if (commands.size() < kRotationCommandBytes) return;
      int rotation = 0;
      if (!parseRotation(commands.data(), rotation)) {
        disconnect(generation, "invalid rotation");
        return;
      }
      commands.erase(commands.begin(), commands.begin() + kRotationCommandBytes);
      if (!state) {
        connection.rotation = rotation;
      } else if (role == kRoleStream) {
        {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          if (rotation != state->rotation) {
            state->rotation = rotation;
            state->settingsChanged = true;  // A new session at the upright size, from an IDR.
            state->keyRequested = true;
          }
        }
        state->wake.notify_one();
      }
      // The recording keeps the panel orientation and ignores rotations.
      continue;
    }
    if (commands[0] == kCommandRole) {
      if (commands.size() < kRoleCommandBytes) return;
      int requested = 0;
      if (!parseRole(commands.data(), requested) || (state && requested != role)) {
        disconnect(generation, state ? "a consumer cannot change its role" : "invalid role");
        return;
      }
      commands.erase(commands.begin(), commands.begin() + kRoleCommandBytes);
      connection.requestedRole = requested;
      continue;
    }
    if (commands[0] == kCommandCanvas) {
      if (commands.size() < kCanvasCommandBytes) return;
      int width = 0, height = 0;
      if (!parseCanvas(commands.data(), width, height)) {
        disconnect(generation, "invalid canvas");
        return;
      }
      commands.erase(commands.begin(), commands.begin() + kCanvasCommandBytes);
      if (!state) {
        connection.canvasWidth = width;
        connection.canvasHeight = height;
      } else if (role == kRoleRecording) {
        {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          if (width != state->canvasWidth || height != state->canvasHeight) {
            state->canvasWidth = width;
            state->canvasHeight = height;
            state->settingsChanged = true;
            state->keyRequested = true;
          }
        }
        state->wake.notify_one();
      }
      // The stream follows the native size and ignores a canvas.
      continue;
    }
    if (commands[0] != kCommandSettings) {
      disconnect(generation, "unknown command");
      return;
    }
    if (commands.size() < kSettingsCommandBytes) return;
    StreamSettings settings;
    if (!parseSettings(commands.data(), settings)) {
      disconnect(generation, "invalid settings");
      return;
    }
    commands.erase(commands.begin(), commands.begin() + kSettingsCommandBytes);
    chooseCaptureModes();
    if (!state) {
      assignSlot(connection, settings);
      // A consumer refused at the limit is gone.
      if (!find(generation)) return;
      continue;
    }
    {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      state->settings = settings;
      state->settingsChanged = true;
      state->keyRequested = true;
      state->fps = settings.fps;
    }
    state->wake.notify_one();
  }
}

void Agent::flushOutput(Connection& connection) {
  for (;;) {
    const uint8_t* data;
    size_t remaining;
    {
      std::lock_guard<std::mutex> guard(outputMutex_);
      if (connection.output.empty()) return;
      data = connection.output.front().bytes.data() + connection.outputOffset;
      remaining = connection.output.front().bytes.size() - connection.outputOffset;
    }
    ssize_t n = send(connection.fd, data, remaining, kSendFlags);
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return;
      disconnect(connection.generation, "write failed");
      return;
    }
    int requestSlot = -1;
    {
      std::lock_guard<std::mutex> guard(outputMutex_);
      connection.outputOffset += size_t(n);
      if (connection.outputOffset == connection.output.front().bytes.size()) {
        connection.outputBytes -= connection.output.front().bytes.size();
        connection.output.pop_front();
        connection.outputOffset = 0;
        int role = connection.role < 0 ? kRoleStream : connection.role;
        if (connection.keyAfterDrain &&
            connection.outputBytes <= kMaxQueuedOutputBytes[role] / 2) {
          connection.keyAfterDrain = false;
          requestSlot = connection.slot;
        }
      }
    }
    if (requestSlot >= 0) {
      // Publish under the waiter's mutex after releasing outputMutex_.
      std::lock_guard<std::mutex> guard(encodeMutex_);
      if (slots_[requestSlot].generation == connection.generation) {
        slots_[requestSlot].keyNeededByOutput = true;
        slots_[requestSlot].wake.notify_one();
      }
    }
  }
}

// @ref LLP 0031#socket-protocol — a rejected consumer learns why it closes
// Tells a consumer that every slot is in use, so that it uses another source instead of
// connecting again at once. Best effort on the non-blocking socket: it finishes a partly sent
// record first, and a consumer that stopped reading gets only the close.
void Agent::sendUnavailable(Connection& connection) {
  std::vector<uint8_t> bytes;
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    if (connection.outputOffset > 0 && !connection.output.empty())
      bytes.assign(connection.output.front().bytes.begin() + ptrdiff_t(connection.outputOffset),
                   connection.output.front().bytes.end());
  }
  size_t start = bytes.size();
  bytes.resize(start + kHeaderBytes);
  encodeHeader(bytes.data() + start, 0, 0, kReplaced, 0, 0, 0);
  size_t sent = 0;
  while (sent < bytes.size()) {
    ssize_t n = send(connection.fd, bytes.data() + sent, bytes.size() - sent, kSendFlags);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return;
    sent += size_t(n);
  }
}

void Agent::disconnect(uint64_t generation, const char* reason) {
  std::unique_ptr<Connection> closed;
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    for (auto it = connections_.begin(); it != connections_.end(); ++it) {
      if ((*it)->generation == generation) {
        closed = std::move(*it);
        connections_.erase(it);
        break;
      }
    }
  }
  if (!closed) return;
  close(closed->fd);
  if (closed->slot >= 0) {
    ConsumerSlot& state = slots_[closed->slot];
    {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      if (state.generation == generation) {
        state.generation = 0;
        state.active = false;
        state.keyRequested = false;
        state.pending.clear();
    state.postedPts = state.deliveredPostPts = 0;  // Back to the frame source's pool.
      }
    }
    state.wake.notify_one();
  }
  char consumer[32] = "unassigned consumer";
  if (closed->slot >= 0)
    snprintf(consumer, sizeof(consumer), "%s consumer %d", roleName(closed->role), closed->slot);
  logLine(
      "%s disconnected: %s (posts=%llu captured=%llu busy=%llu locked=%llu errors=%llu "
      "tails=%llu replaced=%llu)",
      consumer, reason,
      (unsigned long long)posts_.load(), (unsigned long long)captured_.load(),
      (unsigned long long)droppedBusy_.load(), (unsigned long long)skippedLocked_.load(),
      (unsigned long long)captureErrors_.load(), (unsigned long long)lagTails_.load(),
      (unsigned long long)asyncReplaced_.load());
}

// A session option: the file <socket><suffix> wins over the variable. Both are for
// diagnosis and measurements; without them the agent picks the read itself.
std::string Agent::sessionOption(const char* suffix, const char* variable) const {
  const char* value = getenv(variable);
  std::string option = value ? value : "";
  if (FILE* file = fopen((path_ + suffix).c_str(), "r")) {
    char text[32] = {};
    if (fgets(text, sizeof(text), file)) option = text;
    fclose(file);
  }
  while (!option.empty() && (option.back() == '\n' || option.back() == ' ')) option.pop_back();
  return option;
}

void Agent::chooseCaptureModes() {
  std::string read = sessionOption(".read", "EXPO_EMULATOR_CAPTURE_READ");
  ReadMode mode = read == "post"        ? ReadMode::Post
                  : read == "lag"       ? ReadMode::Lag
                  : read == "lag-async" ? ReadMode::LagAsync
                                        : ReadMode::Auto;
  CaptureOptions options;
  options.probe = sessionOption(".probe", "EXPO_EMULATOR_CAPTURE_PROBE") == "1";
  bool anyActive = false;
  for (const ConsumerSlot& slot : slots_) anyActive |= slot.active.load();
  if (!anyActive || mode != readMode_.load()) {
    // The frame of the post before belongs to an earlier session or read; the next post starts
    // again. A settings change for a running role keeps it, so the other role loses no frame.
    {
      std::lock_guard<std::mutex> postGuard(postMutex_);
      previousHandle_ = 0;
    }
    std::lock_guard<std::mutex> guard(asyncMutex_);
    tail_.reset();
    asyncHandle_ = 0;
    for (bool& slot : asyncTake_) slot = false;
  }
  readMode_ = mode;
  frames_->setOptions(options);
  logLine("capture modes: read %s, probe %s", readModeName(mode), options.probe ? "on" : "off");
}

void removeFromPreload() {
  // Children such as crashpad_handler and netsimd must not inherit the agent.
  Dl_info info{};
  const char* inserted = getenv(kPreloadVariable);
  if (!inserted || !dladdr(reinterpret_cast<void*>(&removeFromPreload), &info) ||
      !info.dli_fname)
    return;
  std::string self = info.dli_fname, remaining, entry;
  std::string list = inserted;
  // LD_PRELOAD also separates entries with spaces.
  const char* separators = kPreloadVariable[0] == 'L' ? ": " : ":";
  size_t start = 0;
  while (start <= list.size()) {
    size_t end = list.find_first_of(separators, start);
    if (end == std::string::npos) end = list.size();
    entry = list.substr(start, end - start);
    if (!entry.empty() && entry != self) remaining += (remaining.empty() ? "" : ":") + entry;
    start = end + 1;
  }
  if (remaining.empty())
    unsetenv(kPreloadVariable);
  else
    setenv(kPreloadVariable, remaining.c_str(), 1);
}

void runAgent(std::string socketPath) {
  nameThread("expo-cap-socket");
  gum_init_embedded();
  GumModule* backend = nullptr;
  for (int attempt = 0; attempt < 1200 && !backend; attempt++) {
    backend = gum_process_find_module_by_name(kRendererModule);
    if (!backend) std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  if (!backend) {
    logLine("capture disabled: the gfxstream renderer did not load");
    return;
  }
  agent = new Agent();
  std::string error;
  if (!agent->initialize(backend, error)) {
    logLine("capture disabled: %s", error.c_str());
    return;
  }
  // initialize() waits for FrameBuffer and resolves dispatch before the hook is installed.
  GumInterceptor* interceptor = gum_interceptor_obtain();
  GumInvocationListener* listener =
      gum_make_call_listener(onPostEnter, onPostLeave, nullptr, nullptr);
  if (gum_interceptor_attach(interceptor, agent->postTarget(), listener, nullptr) !=
      GUM_ATTACH_OK) {
    logLine("capture disabled: could not hook the renderer's display post");
    return;
  }
  if (!agent->listen(socketPath, error)) {
    logLine("capture disabled: %s", error.c_str());
    return;
  }
  logLine("ready on %s", socketPath.c_str());
  agent->serve();
}

}  // namespace
}  // namespace expo_capture

// @ref LLP 0031#loading — preloaded at launch; only QEMU runs the agent, and its children do not inherit it
__attribute__((constructor)) static void expoEmulatorCaptureInit() {
  expo_capture::guardCallback("capture disabled during startup", [] {
    const char* name = expo_capture::programName();
    if (!name || strncmp(name, "qemu-system", 11) != 0) return;
    expo_capture::removeFromPreload();
    const char* socketPath = getenv("EXPO_EMULATOR_CAPTURE_SOCKET");
    if (const char* logPath = getenv("EXPO_EMULATOR_CAPTURE_LOG")) {
      // O_NOFOLLOW: a symlink at the log path must not redirect the writes to another file.
      int fd = open(logPath, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
      if (fd >= 0) {
        if (FILE* file = fdopen(fd, "a"))
          expo_capture::logFile = file;
        else
          close(fd);
      }
    }
    if (!socketPath || !*socketPath) {
      expo_capture::logLine("capture disabled: EXPO_EMULATOR_CAPTURE_SOCKET is not set");
      return;
    }
    std::thread([path = std::string(socketPath)] {
      expo_capture::guardCallback("capture disabled during startup", [&] {
        expo_capture::runAgent(path);
      });
    }).detach();
  });
}

// The only exported symbol: lets tools confirm which agent build is loaded.
extern "C" __attribute__((visibility("default"))) const char* expo_emulator_capture_version() {
  return EXPO_EMULATOR_CAPTURE_VERSION;
}
