// SPDX-License-Identifier: MIT
// Capture agent preloaded into the Android Emulator's QEMU process
// (DYLD_INSERT_LIBRARIES on macOS, LD_PRELOAD on Linux). It hooks gfxstream's
// display post, copies posted color buffers out of the renderer, encodes them to
// H.264, and serves one consumer on a Unix socket.
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#include <algorithm>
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
#include <vector>
#include "encoder.h"
#include "encoder-wake.h"
#include "callback.h"
#include "frame-source.h"
#include "frida-gum.h"
#include "gfxstream.h"
#include "log.h"
#include "lag-tail.h"
#include "protocol.h"
#include "socket-input.h"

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
// Above this, delta frames are dropped; a keyframe is requested once the queue drains to half.
constexpr size_t kMaxQueuedOutputBytes = 8 * 1024 * 1024;
// Keyframes and control records are never dropped. A consumer whose queue grows past this
// stopped reading, and the agent closes it.
constexpr size_t kMaxBufferedOutputBytes = 32 * 1024 * 1024;
constexpr int kSocketBufferBytes = 4 * 1024 * 1024;
constexpr size_t kMaxPendingFrames = 2;
// Lag read: each post copies the frame of the post before, which the renderer has finished.
// The capture worker also reads the last post at its LagTail deadline.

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
  uint64_t generation = 0;
  bool droppable = false;  // Delta frames may be dropped under backpressure.
};

struct PendingFrame {
  CapturedFrame frame;
  uint64_t ptsUs = 0;
  uint64_t generation = 0;
};

double threadCpuSeconds() {
  timespec time{};
  if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &time) != 0) return 0;
  return double(time.tv_sec) + double(time.tv_nsec) / 1e9;
}

// Encoder thread timings, logged every 10 seconds while a consumer streams.
struct EncoderStats {
  // The agent's counters: all posts, and the render thread's time inside them.
  const std::atomic<uint64_t>* posts = nullptr;
  const std::atomic<uint64_t>* postUs = nullptr;
  uint64_t frames = 0, postsSince = 0, postUsSince = 0;
  double captureMs = 0, waitMs = 0, readMs = 0, encodeMs = 0, convertMs = 0;
  double threadCpu = threadCpuSeconds();
  Clock::time_point since = Clock::now();

  void reset() {
    auto postCounter = posts;
    auto postTime = postUs;
    *this = EncoderStats{};
    posts = postCounter;
    postUs = postTime;
    postsSince = posts ? posts->load() : 0;
    postUsSince = postUs ? postUs->load() : 0;
  }
  void record(const CapturedFrame& frame, double frameEncodeMs, double frameConvertMs) {
    frames++;
    captureMs += frame.captureMs;
    waitMs += frame.waitMs;
    readMs += frame.readMs;
    encodeMs += frameEncodeMs;
    convertMs += frameConvertMs;
    double wall = std::chrono::duration<double>(Clock::now() - since).count();
    if (wall < 10) return;
    double cpu = threadCpuSeconds();
    uint64_t postCount = posts ? posts->load() - postsSince : 0;
    double postMs = postUs ? double(postUs->load() - postUsSince) / 1000 : 0;
    logLine("stats: %.1f fps, posts %.1f/s, render thread %.2f ms per post, capture %.2f ms "
            "(wait %.2f, read %.2f), encode %.2f ms (convert %.2f), encoder thread %.0f%% CPU",
            frames / wall, postCount / wall, postCount ? postMs / double(postCount) : 0,
            captureMs / frames, waitMs / frames, readMs / frames, encodeMs / frames,
            convertMs / frames, (cpu - threadCpu) / wall * 100);
    reset();
  }
};

enum class ReadMode { Auto, Post, Lag, LagAsync };

const char* readModeName(ReadMode mode) {
  switch (mode) {
    case ReadMode::Post: return "post";
    case ReadMode::Lag: return "lag";
    case ReadMode::LagAsync: return "lag-async";
    default: return "auto";
  }
}

class Agent {
 public:
  bool initialize(GumModule* backend, std::string& error);
  void* postTarget() const { return g_.postImpl; }
  bool listen(const std::string& path, std::string& error);
  void serve();
  void onPost(uint32_t handle, bool needLockAndBind);

 private:
  void encoderLoop();
  void captureLoop();
  void capturePost(uint32_t handle, bool needLockAndBind);
  ReadMode effectiveReadMode() const;
  void chooseCaptureModes();
  std::string sessionOption(const char* file, const char* variable) const;
  bool captureNow(PendingFrame& out);
  bool captureFinalPost(PendingFrame& out);
  void accept();
  void readCommands();
  void flushOutput();
  void disconnect(const char* reason);
  void sendRecord(uint64_t generation, uint32_t flags, uint32_t width, uint32_t height,
                  uint32_t fps, const uint8_t* payload, size_t length, uint64_t ptsUs = 0,
                  bool droppable = false);
  uint64_t nextPts();
  void wake();
  std::string helloJson();

  Gfxstream g_;
  std::unique_ptr<FrameSource> frames_;
  Clock::time_point start_ = Clock::now();

  // Capture state shared with the render thread.
  std::atomic<bool> active_{false};
  std::atomic<int> captureFps_{kNativeFps};
  std::atomic<uint64_t> posts_{0}, captured_{0}, skippedLocked_{0}, droppedBusy_{0},
      captureErrors_{0};
  std::mutex postMutex_;  // Guards pacer_ if more than one thread posts.
  std::mutex pacerMutex_;  // Shared by posts and tail reads.
  FramePacer pacer_;
  // Retain a paced/busy final post until its next frame slot. Guarded by encodeMutex_.
  uint32_t finalHandle_ = 0;
  uint64_t finalPts_ = 0, discardThroughPts_ = 0;
  std::atomic<bool> finalPostPending_{false};
  std::atomic<uint64_t> postUs_{0};  // The render thread's time inside captured posts.

  // How posts read frames, chosen at each consumer's settings (see chooseCaptureModes()).
  std::atomic<ReadMode> readMode_{ReadMode::Auto};
  uint64_t previousPts_ = 0;
  uint32_t previousHandle_ = 0;  // Lag read; guarded by postMutex_.
  LagTail tail_;  // Guarded by asyncMutex_, including the worker wait.
  std::atomic<uint64_t> lagTails_{0};
  // Lag + async: the newest copy request from the render thread, guarded by asyncMutex_.
  std::mutex asyncMutex_;
  std::condition_variable asyncWake_;
  uint32_t asyncHandle_ = 0;
  uint64_t asyncPts_ = 0;
  uint64_t asyncGeneration_ = 0, tailGeneration_ = 0, tailPts_ = 0;
  std::atomic<uint64_t> asyncReplaced_{0};  // Requests replaced before captureLoop() took them.

  // Encoder thread inputs, guarded by encodeMutex_. Only the encoder thread
  // owns the H264Encoder. Its callbacks may take encodeMutex_, so resetting or
  // calling the encoder must happen outside that mutex.
  std::mutex encodeMutex_;
  std::condition_variable encodeWake_;
  std::deque<PendingFrame> pending_;
  StreamSettings settings_;
  int rotation_ = 0;  // Android display rotation from the consumer's 'R'; 0 to 3.
  bool settingsChanged_ = false;
  bool keyRequested_ = false;
  uint64_t generation_ = 0;  // Changes with every consumer connection.
  int announcedWidth_ = 0, announcedHeight_ = 0;  // Native size the consumer knows.
  std::atomic<bool> keyNeededByOutput_{false};
  uint64_t lastPts_ = 0;
  std::mutex ptsMutex_;

  // Socket state; the serve() thread owns the descriptors.
  std::string path_;
  int listener_ = -1;
  int client_ = -1;
  int socketLock_ = -1;
  int wakePipe_[2] = {-1, -1};
  std::vector<uint8_t> commands_;
  std::mutex outputMutex_;
  std::deque<OutputRecord> output_;
  size_t outputBytes_ = 0;
  size_t outputOffset_ = 0;  // Bytes of output_.front() already written.
  std::atomic<uint64_t> clientGeneration_{0};
  bool dropUntilKey_ = false;
  bool keyAfterDrain_ = false;  // Request a keyframe once the queue drains to half.
  std::atomic<bool> outputStalled_{false};
};

Agent* agent = nullptr;
// Set once the socket is bound; removed at a normal emulator exit so consumers
// do not find a socket that nothing serves. A killed emulator leaves it behind;
// consumers and the next agent treat an unanswered socket as gone.
char boundSocketPath[sizeof(sockaddr_un::sun_path)] = {};
void unlinkBoundSocket() {
  if (boundSocketPath[0]) unlink(boundSocketPath);
}

void onPostEnter(GumInvocationContext* context, gpointer) {
  // FrameBuffer::Impl::postImpl(this, handle, callback, needLockAndBind, repaint).
  auto handle = uint32_t(uintptr_t(gum_invocation_context_get_nth_argument(context, 1)));
  bool needLockAndBind = uintptr_t(gum_invocation_context_get_nth_argument(context, 3)) & 0xff;
  agent->onPost(handle, needLockAndBind);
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
  std::thread([this] {
    guardCallback("encoder stopped", [this] { encoderLoop(); });
  }).detach();
  std::thread([this] {
    guardCallback("capture stopped", [this] { captureLoop(); });
  }).detach();
  return true;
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
#if defined(__linux__)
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

void Agent::capturePost(uint32_t handle, bool needLockAndBind) {
  posts_++;
  if (!active_.load(std::memory_order_relaxed)) return;
  if (!needLockAndBind) {
    // @ref LLP 0031#hook-point — the caller already holds the non-recursive FrameBuffer lock
    skippedLocked_++;
    {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      // Do not satisfy a later K with an obsolete retained post. Read the new
      // static display after the renderer releases its non-recursive lock.
      finalHandle_ = 0;
      finalPostPending_ = false;
      discardThroughPts_ = nextPts();
      { std::lock_guard<std::mutex> tailGuard(asyncMutex_); tail_.reset(); asyncHandle_ = 0; }
      pending_.clear();
      keyRequested_ = true;
      encodeWake_.notify_one();
    }
    return;
  }
  PendingFrame pending;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    if (!active_) return;
    pending.ptsUs = nextPts(); // Serialize selection with on-demand reads.
    pending.generation = generation_;
    finalHandle_ = handle;
    finalPts_ = pending.ptsUs;
    finalPostPending_ = true;
    // Reserve the pixels before gfxstream publishes them, through the worker's read.
    if (effectiveReadMode() != ReadMode::Post) {
      std::lock_guard<std::mutex> tailGuard(asyncMutex_);
      tail_.post(handle, int64_t(pending.ptsUs));
      tailGeneration_ = pending.generation;
      tailPts_ = pending.ptsUs;
    }
  }
  encodeWake_.notify_one();
  asyncWake_.notify_one();
  auto entered = Clock::now();
  struct PostTimer {
    std::atomic<uint64_t>& total;
    Clock::time_point entered;
    ~PostTimer() {
      total += uint64_t(
          std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - entered).count());
    }
  } timer{postUs_, entered};
  std::unique_lock<std::mutex> postLock(postMutex_, std::try_to_lock);
  if (!postLock.owns_lock()) {
    droppedBusy_++;
    return;
  }
  int64_t elapsedUs =
      std::chrono::duration_cast<std::chrono::microseconds>(entered - start_).count();
  ReadMode mode = effectiveReadMode();
  bool lag = mode == ReadMode::Lag || mode == ReadMode::LagAsync;
  uint32_t readHandle = handle;
  if (lag) {
    // The frame of this post waits for the next post, or for the capture worker's tail rule.
    readHandle = previousHandle_;
    uint64_t postedPts = pending.ptsUs;
    pending.ptsUs = previousPts_;
    previousHandle_ = handle;
    previousPts_ = postedPts;
  }
  bool take = false;
  if (readHandle) {
    std::lock_guard<std::mutex> guard(pacerMutex_);
    take = pacer_.take(elapsedUs, captureFps_.load());
  }
  if (take) {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    if (pending_.size() >= kMaxPendingFrames) {
      droppedBusy_++;
      take = false;
    }
  }
  if (lag) {
    {
      // The final post's deadline was published at entry, even if this post was busy.
      std::lock_guard<std::mutex> guard(asyncMutex_);
      if (mode == ReadMode::LagAsync && take) {
        if (asyncHandle_) asyncReplaced_++;
        asyncHandle_ = readHandle;
        asyncPts_ = pending.ptsUs;
        asyncGeneration_ = pending.generation;
      }
    }
    asyncWake_.notify_one();
    if (mode == ReadMode::LagAsync) return;
  }
  if (!take) return;
  std::string error;
  if (!frames_->capture(readHandle, pending.frame, error)) {
    if (captureErrors_++ % 300 == 0) logLine("frame capture failed: %s", error.c_str());
    return;
  }
  captured_++;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    if (!active_ || generation_ != pending.generation || pending.ptsUs <= discardThroughPts_) return;
    if (finalPts_ == pending.ptsUs) finalPostPending_ = false;
    pending_.push_back(std::move(pending));
  }
  encodeWake_.notify_one();
}

// @ref LLP 0031#socket-protocol — a skipped final post uses the same pacing budget
bool Agent::captureFinalPost(PendingFrame& out) {
  if (effectiveReadMode() != ReadMode::Post) return false;
  std::unique_lock<std::mutex> postLock(postMutex_, std::try_to_lock);
  if (!postLock.owns_lock()) return false;
  uint32_t handle;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    if (!active_ || !finalPostPending_) return false;
    handle = finalHandle_;
    out.ptsUs = finalPts_;
    out.generation = generation_;
  }
  int64_t elapsed = std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - start_).count();
  {
    std::lock_guard<std::mutex> pace(pacerMutex_);
    if (!pacer_.take(elapsed, captureFps_.load())) return false;
  }
  std::string error;
  if (!frames_->capture(handle, out.frame, error)) {
    if (captureErrors_++ % 300 == 0) logLine("final-frame capture failed: %s", error.c_str());
    return false;
  }
  std::lock_guard<std::mutex> guard(encodeMutex_);
  if (!active_ || generation_ != out.generation) return false;
  if (finalPts_ == out.ptsUs) finalPostPending_ = false;
  captured_++;
  return true;
}

// Lag + async: copies the frame of the post before on its own thread. The frame source
// serializes reads, and the renderer's read takes the FrameBuffer lock itself.
void Agent::captureLoop() {
  for (;;) {
    uint32_t handle = 0;
    uint64_t ptsUs = 0, generation = 0;
    std::optional<LagTail::Request> tail;
    {
      std::unique_lock<std::mutex> lock(asyncMutex_);
      for (;;) {
        int64_t nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
                            Clock::now() - start_).count();
        // Prefer a due tail over queued work so a stalled capture worker eventually
        // delivers the final frame even if it still has an older request.
        tail = tail_.takeIfDue(nowUs);
        if (tail) {
          handle = tail->handle;
          ptsUs = tailPts_;
          generation = tailGeneration_;
          asyncHandle_ = 0;  // Older queued work cannot follow this newer frame.
          break;
        }
        if (asyncHandle_) {
          handle = asyncHandle_;
          ptsUs = asyncPts_;
          generation = asyncGeneration_;
          asyncHandle_ = 0;
          break;
        }
        if (tail_.pending())
          asyncWake_.wait_until(lock, start_ + std::chrono::microseconds(tail_.dueUs()));
        else
          asyncWake_.wait(lock);
      }
    }
    const auto retryTail = [&] {
      if (!tail) return;
      std::lock_guard<std::mutex> guard(asyncMutex_);
      tail_.retry(*tail, std::chrono::duration_cast<std::chrono::microseconds>(
                            Clock::now() - start_).count());
    };
    try {
      if (!active_.load(std::memory_order_relaxed)) continue;
      if (tail) {
        // Release the wait lock before taking the pacer lock, matching the post's
        // pacer -> async order. Keep postMutex_ exclusive to concurrent posts, so
        // a tail cannot make a final post fail its try-lock and lose its handle.
        std::lock_guard<std::mutex> pacerGuard(pacerMutex_);
        std::lock_guard<std::mutex> tailGuard(asyncMutex_);
        int64_t nowUs = std::chrono::duration_cast<std::chrono::microseconds>(
                            Clock::now() - start_).count();
        if (!tail_.pace(*tail, pacer_, nowUs, captureFps_.load())) continue;
      }
      PendingFrame pending;
      pending.generation = generation;
      pending.ptsUs = ptsUs;
      std::string error;
      if (!frames_->capture(handle, pending.frame, error)) {
        if (captureErrors_++ % 300 == 0) logLine("frame capture failed: %s", error.c_str());
        retryTail();
        continue;
      }
      // Preserve the timestamp selected at the post, not the later read completion.
      if (tail) lagTails_++;
      captured_++;
      {
        std::lock_guard<std::mutex> guard(encodeMutex_);
        if (!active_ || generation_ != pending.generation || pending.ptsUs <= discardThroughPts_) continue;
        if (finalPts_ == pending.ptsUs) finalPostPending_ = false;
        if (pending_.size() >= kMaxPendingFrames) {
          droppedBusy_++;
          if (!tail) continue;
          // The final frame supersedes old queued frames; dropping it would leave
          // a static screen showing the penultimate post indefinitely.
          pending_.pop_front();
        }
        pending_.push_back(std::move(pending));
      }
      encodeWake_.notify_one();
    } catch (...) {
      // An exception must not leave this thread: std::terminate would end QEMU.
      captureErrors_++;
      retryTail();
    }
  }
}

uint64_t Agent::nextPts() {
  std::lock_guard<std::mutex> guard(ptsMutex_);
  uint64_t now = uint64_t(
      std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - start_).count());
  lastPts_ = std::max(now, lastPts_ + 1);
  return lastPts_;
}

bool Agent::captureNow(PendingFrame& out) {
  uint32_t handle;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    if (!pending_.empty() || finalPostPending_) return false;
    out.ptsUs = nextPts();
    out.generation = generation_;
  }
  // lastPostedHandle takes the renderer lock. Never wait for it under encodeMutex_:
  // a lock-held renderer post may need that mutex before it can return.
  handle = lastPostedHandle(g_);
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    if (!active_ || generation_ != out.generation || !pending_.empty() ||
        finalPostPending_ || finalPts_ > out.ptsUs || out.ptsUs <= discardThroughPts_) return false;
  }
  if (!handle) return false;
  std::string error;
  if (!frames_->capture(handle, out.frame, error)) {
    if (captureErrors_++ % 300 == 0) logLine("on-demand capture failed: %s", error.c_str());
    return false;
  }
  captured_++;
  return true;
}

void Agent::encoderLoop() {
  // Owned by this thread alone. Resetting it waits for its VideoToolbox
  // callbacks, so never reset it while holding encodeMutex_.
  std::unique_ptr<H264Encoder> encoder;
  EncoderStats stats;
  uint64_t encoderGeneration = 0;
  int encoderNativeWidth = 0, encoderNativeHeight = 0;
  auto lastFrameAt = Clock::now() - std::chrono::hours(1);
  uint64_t lastEncodedPts = 0;
  std::string lastConfigureError;
  stats.posts = &posts_;
  stats.postUs = &postUs_;
  stats.reset();
  for (;;) {
    try {
      PendingFrame pending;
      bool havePending = false, configure = false, forceKey = false, active = false;
      StreamSettings settings;
      int rotation = 0;
      uint64_t generation;
      int announcedWidth, announcedHeight;
      {
        std::unique_lock<std::mutex> lock(encodeMutex_);
        waitForEncoderWork(encodeWake_, lock, keyRequested_, keyNeededByOutput_,
                           [&] { return !pending_.empty() || settingsChanged_; }, &finalPostPending_);
        active = active_;
        generation = generation_;
        configure = settingsChanged_;
        settingsChanged_ = false;
        settings = settings_;
        rotation = rotation_;
        while (!pending_.empty()) {  // Keep only the newest frame.
          if (!havePending || pending_.front().ptsUs > pending.ptsUs)
            pending = std::move(pending_.front());
          pending_.pop_front();
          havePending = true;
        }
        forceKey = keyNeededByOutput_.exchange(false) || keyRequested_;
        keyRequested_ = false;
        announcedWidth = announcedWidth_;
        announcedHeight = announcedHeight_;
      }
      if (!active || generation != encoderGeneration || configure) {
        encoder.reset();  // Waits for packets of the old session.
        encoderGeneration = generation;
      }
      if (!active) continue;
      if (!havePending) havePending = captureFinalPost(pending);
      if (!havePending && !finalPostPending_ && (forceKey || !encoder) &&
          Clock::now() - lastFrameAt >= kIdleKeyFrameDelay) {
        // A static screen posts nothing; capture the last posted frame instead.
        havePending = captureNow(pending);
      }
      if (!havePending) {
        if (forceKey || !encoder) {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          keyRequested_ = true;  // Retry once a frame is available.
        }
        continue;
      }
      {
        std::lock_guard<std::mutex> guard(encodeMutex_);
        if (!active_ || generation_ != pending.generation || pending.ptsUs <= discardThroughPts_) continue;
      }
      // PTS is reserved before reading pixels: a slow older read cannot displace a newer post.
      if (pending.ptsUs <= lastEncodedPts) {
        if (forceKey) {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          keyRequested_ = true;  // For the next frame.
        }
        continue;
      }
      lastFrameAt = Clock::now();
      if (!encoder || pending.frame.width != encoderNativeWidth ||
          pending.frame.height != encoderNativeHeight) {
        encoder.reset();
        auto [uprightWidth, uprightHeight] =
            uprightSize(pending.frame.width, pending.frame.height, rotation);
        auto [width, height] = streamSize(uprightWidth, uprightHeight, settings.maxSize);
        uint32_t fps = uint32_t(settings.fps);
        auto next = createH264Encoder(
            [this, generation, width = uint32_t(width), height = uint32_t(height),
             fps](EncodedPacket&& packet) {
              sendRecord(generation, packet.key ? kKeyFrame : kFrame, width, height, fps,
                         packet.data.data(), packet.data.size(), packet.ptsUs, !packet.key);
            },
            [this, generation](const std::string& message) {
              logLine("%s", message.c_str());
              {
                std::lock_guard<std::mutex> guard(encodeMutex_);
                if (!active_ || generation != generation_) return;
                keyNeededByOutput_ = true;
              }
              encodeWake_.notify_one();
            });
        std::string error;
        if (!next->configure(width, height, settings.fps, settings.bitRate, rotation, error)) {
          // A missing encoder fails every 200 ms until the host changes; log each error once.
          if (error != lastConfigureError) logLine("%s", error.c_str());
          lastConfigureError = error;
          std::this_thread::sleep_for(std::chrono::milliseconds(200));
          continue;
        }
        lastConfigureError.clear();
        if (pending.frame.width != announcedWidth || pending.frame.height != announcedHeight) {
          {
            std::lock_guard<std::mutex> guard(encodeMutex_);
            if (generation == generation_) {
              announcedWidth_ = pending.frame.width;
              announcedHeight_ = pending.frame.height;
            }
          }
          sendRecord(generation, kResized, uint32_t(pending.frame.width),
                     uint32_t(pending.frame.height), fps, nullptr, 0);
        }
        std::string details = std::string("{\"framePath\":\"") + framePathName(pending.frame.path) +
                              "\",\"hardwareEncoder\":" + (next->hardware() ? "true" : "false") +
                              ",\"encoder\":\"" + jsonEscape(next->encoderId()) +
                              "\",\"rotation\":" + std::to_string(rotation) + "}";
        sendRecord(generation, kConfigured, uint32_t(width), uint32_t(height), fps,
                   reinterpret_cast<const uint8_t*>(details.data()), details.size());
        logLine("streaming %dx%d@%d from %dx%d native at rotation %d, %s frames, %s encoder %s",
                width, height, settings.fps, pending.frame.width, pending.frame.height, rotation,
                framePathName(pending.frame.path), next->hardware() ? "hardware" : "software",
                next->encoderId().c_str());
        encoder = std::move(next);
        encoderNativeWidth = pending.frame.width;
        encoderNativeHeight = pending.frame.height;
        forceKey = true;
        stats.reset();
      }
      std::string error;
      auto encodeStart = Clock::now();
      bool encoded = encoder->encode(pending.frame, pending.ptsUs, forceKey, error);
      lastEncodedPts = pending.ptsUs;
      stats.record(pending.frame,
                   std::chrono::duration<double, std::milli>(Clock::now() - encodeStart).count(),
                   encoder->lastConvertMs());
      pending.frame.pixels = FramePixels();  // Back to the frame source's pool.
      if (!encoded) {
        logLine("%s", error.c_str());
        if (forceKey) {
          std::lock_guard<std::mutex> guard(encodeMutex_);
          keyRequested_ = true;
        }
      }
    } catch (const std::exception& error) {
      // An exception must not leave this thread: std::terminate would end QEMU.
      logLine("encoder error: %s", error.what());
      encoder.reset();
      std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
  }
}

void Agent::sendRecord(uint64_t generation, uint32_t flags, uint32_t width, uint32_t height,
                       uint32_t fps, const uint8_t* payload, size_t length, uint64_t ptsUs,
                       bool droppable) {
  if (length > kMaxPayloadBytes) {
    bool request = false;
    {
      std::lock_guard<std::mutex> guard(outputMutex_);
      if (generation != clientGeneration_) return;
      if (flags == kKeyFrame || flags == kFrame) {
        dropUntilKey_ = true;
        keyAfterDrain_ = outputBytes_ > kMaxQueuedOutputBytes / 2;
        request = !keyAfterDrain_;
      }
    }
    if (request) {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      keyNeededByOutput_ = true;
      encodeWake_.notify_one();
    }
    logLine("dropping an oversized %zu byte record", length);
    return;
  }
  OutputRecord record;
  record.generation = generation;
  record.droppable = droppable;
  record.bytes.resize(kHeaderBytes + length);
  encodeHeader(record.bytes.data(), uint32_t(length), ptsUs, flags, width, height, fps);
  if (length) memcpy(record.bytes.data() + kHeaderBytes, payload, length);
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    if (generation != clientGeneration_) return;
    if (flags == kKeyFrame) dropUntilKey_ = keyAfterDrain_ = false;
    if (droppable && dropUntilKey_) return;
    if (droppable && outputBytes_ + record.bytes.size() > kMaxQueuedOutputBytes) {
      // The consumer is behind: drop delta frames until the next keyframe, and ask for it
      // only once the queue drains, so a consumer that stopped reading gets no keyframes.
      dropUntilKey_ = keyAfterDrain_ = true;
      return;
    }
    if (outputBytes_ + record.bytes.size() > kMaxBufferedOutputBytes) {
      outputStalled_ = true;  // serve() closes the consumer.
    } else {
      outputBytes_ += record.bytes.size();
      output_.push_back(std::move(record));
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
  // posts counts every display post since the agent started, with or without a
  // consumer, so two hellos give the renderer's frame rate without capture.
  std::string hello =
      std::string("{\"protocol\":") + std::to_string(kProtocolVersion) + ",\"version\":\"" +
      EXPO_EMULATOR_CAPTURE_VERSION + "\",\"platform\":\"" + kPlatform + "\",\"gpuAvailable\":" +
      (g_.gpuEntryPointsAvailable() && !frames_->gpuUnavailable() ? "true" : "false") +
      ",\"renderer\":\"" + jsonEscape(g_.path) + "\",\"posts\":" + std::to_string(posts_.load());
  // A consumer that sees encoderError stops: no session can start until the host has the
  // encoder (on Linux, x264 build 165).
  std::string encoderError = h264EncoderProblem();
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
  fcntl(listener_, F_SETFL, O_NONBLOCK);
  path_ = path;
  snprintf(boundSocketPath, sizeof(boundSocketPath), "%s", path.c_str());
  atexit(unlinkBoundSocket);
  return true;
}

void Agent::serve() {
  for (;;) {
    try {
      pollfd fds[3] = {{listener_, POLLIN, 0}, {wakePipe_[0], POLLIN, 0}, {client_, 0, 0}};
      nfds_t count = 2;
      if (client_ >= 0) {
        std::lock_guard<std::mutex> guard(outputMutex_);
        fds[2].events = short(POLLIN | (output_.empty() ? 0 : POLLOUT));
        count = 3;
      }
      if (poll(fds, count, 1000) < 0) {
        if (errno == EINTR) continue;
        logLine("poll failed: %s", strerror(errno));
        return;
      }
      if (fds[1].revents) {
        uint8_t drain[64];
        while (read(wakePipe_[0], drain, sizeof(drain)) > 0) {
        }
      }
      if (outputStalled_.exchange(false)) disconnect("consumer stopped reading");
      if (client_ >= 0 && count == 3) {
        if (fds[2].revents & (POLLERR | POLLNVAL)) {
          disconnect("socket error");
          continue;
        }
        if (fds[2].revents & (POLLIN | POLLHUP)) readCommands();
        if (client_ >= 0) flushOutput();
      }
      // Handle the polled consumer before replacing it. Its POLLERR/POLLHUP belongs to
      // the old connection and must never disconnect a newly accepted consumer.
      if (fds[0].revents & POLLIN) accept();
    } catch (const std::exception& error) {
      // An exception must not leave this thread either: std::terminate would end QEMU.
      logLine("socket error: %s", error.what());
      disconnect("agent error");
    }
  }
}

void Agent::accept() {
  int next = ::accept(listener_, nullptr, nullptr);
  if (next < 0) return;
#if defined(SO_NOSIGPIPE)
  int noPipe = 1;
  setsockopt(next, SOL_SOCKET, SO_NOSIGPIPE, &noPipe, sizeof(noPipe));
#endif
  // Drain bounded pending commands so a close behind K/R is visible before a reconnect.
  for (int batch = 0; batch < 2 && client_ >= 0; batch++) readCommands();
  if (client_ >= 0) {
    // First consumer keeps ownership. Tell the rejected peer before closing it.
    uint8_t bytes[kHeaderBytes];
    encodeHeader(bytes, 0, 0, kReplaced, 0, 0, 0);
    send(next, bytes, sizeof(bytes), MSG_DONTWAIT | kSendFlags);
    close(next);
    return;
  }
  fcntl(next, F_SETFD, FD_CLOEXEC);
  fcntl(next, F_SETFL, O_NONBLOCK);
  int size = kSocketBufferBytes;
#if defined(SO_NOSIGPIPE)
  int one = 1;
  setsockopt(next, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
  setsockopt(next, SOL_SOCKET, SO_SNDBUF, &size, sizeof(size));
  client_ = next;
  commands_.clear();
  uint64_t generation;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    generation = ++generation_;
    rotation_ = 0;  // A new consumer starts upright until it sends 'R'.
  }
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    clientGeneration_ = generation;
    dropUntilKey_ = false;
  }
  int width = 0, height = 0;
  void* fb = g_.getFB();
  if (!fb || !colorBufferSize(g_, lastPostedHandle(g_), width, height)) {
    width = fb ? g_.frameBufferWidth(fb) : 0;
    height = fb ? g_.frameBufferHeight(fb) : 0;
  }
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    announcedWidth_ = width;
    announcedHeight_ = height;
  }
  std::string hello = helloJson();
  sendRecord(generation, kHello, uint32_t(width), uint32_t(height), kNativeFps,
             reinterpret_cast<const uint8_t*>(hello.data()), hello.size());
  logLine("consumer connected; native %dx%d", width, height);
}

void Agent::readCommands() {
  {
    ssize_t n = readCommandBatch(client_, commands_);
    if (n == 0) {
      disconnect("consumer closed the socket");
      return;
    }
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return;
      disconnect("read failed");
      return;
    }
  }
  while (!commands_.empty()) {
    if (commands_[0] == kCommandKeyFrame) {
      commands_.erase(commands_.begin());
      {
        std::lock_guard<std::mutex> guard(encodeMutex_);
        keyRequested_ = true;
      }
      encodeWake_.notify_one();
      continue;
    }
    if (commands_[0] == kCommandRotation) {
      if (commands_.size() < kRotationCommandBytes) return;
      int rotation = 0;
      if (!parseRotation(commands_.data(), rotation)) {
        disconnect("invalid rotation");
        return;
      }
      commands_.erase(commands_.begin(), commands_.begin() + kRotationCommandBytes);
      {
        std::lock_guard<std::mutex> guard(encodeMutex_);
        if (rotation != rotation_) {
          rotation_ = rotation;
          settingsChanged_ = true;  // A new session at the upright size, from an IDR.
          keyRequested_ = true;
        }
      }
      encodeWake_.notify_one();
      continue;
    }
    if (commands_[0] != kCommandSettings) {
      disconnect("unknown command");
      return;
    }
    if (commands_.size() < kSettingsCommandBytes) return;
    StreamSettings settings;
    if (!parseSettings(commands_.data(), settings)) {
      disconnect("invalid settings");
      return;
    }
    commands_.erase(commands_.begin(), commands_.begin() + kSettingsCommandBytes);
    chooseCaptureModes();
    {
      std::lock_guard<std::mutex> guard(encodeMutex_);
      settings_ = settings;
      settingsChanged_ = true;
      keyRequested_ = true;
      captureFps_ = settings.fps;
      active_ = true;
    }
    encodeWake_.notify_one();
  }
}

void Agent::flushOutput() {
  for (;;) {
    const uint8_t* data;
    size_t remaining;
    {
      std::lock_guard<std::mutex> guard(outputMutex_);
      while (!output_.empty() && output_.front().generation != clientGeneration_) {
        outputBytes_ -= output_.front().bytes.size();
        output_.pop_front();
        outputOffset_ = 0;
      }
      if (output_.empty()) return;
      data = output_.front().bytes.data() + outputOffset_;
      remaining = output_.front().bytes.size() - outputOffset_;
    }
    ssize_t n = send(client_, data, remaining, kSendFlags);
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return;
      disconnect("write failed");
      return;
    }
    bool requestKey = false;
    {
      std::lock_guard<std::mutex> guard(outputMutex_);
      outputOffset_ += size_t(n);
      if (outputOffset_ == output_.front().bytes.size()) {
        outputBytes_ -= output_.front().bytes.size();
        output_.pop_front();
        outputOffset_ = 0;
        if (keyAfterDrain_ && outputBytes_ <= kMaxQueuedOutputBytes / 2) {
          keyAfterDrain_ = false;
          requestKey = true;
        }
      }
    }
    if (requestKey) {
      // Publish under the waiter's mutex so a notification cannot be lost between
      // its predicate check and sleep. Never hold outputMutex_ while taking it.
      std::lock_guard<std::mutex> guard(encodeMutex_);
      keyNeededByOutput_ = true;
      encodeWake_.notify_one();
    }
  }
}

void Agent::disconnect(const char* reason) {
  if (client_ < 0) return;
  close(client_);
  client_ = -1;
  active_ = false;
  {
    std::lock_guard<std::mutex> guard(encodeMutex_);
    generation_++;
    pending_.clear();
    finalPostPending_ = false;
    finalHandle_ = 0;
    keyRequested_ = false;
  }
  {
    std::lock_guard<std::mutex> guard(outputMutex_);
    clientGeneration_ = 0;
    output_.clear();
    outputBytes_ = 0;
    outputOffset_ = 0;
    dropUntilKey_ = keyAfterDrain_ = false;
  }
  outputStalled_ = false;
  encodeWake_.notify_one();
  logLine(
      "consumer disconnected: %s (posts=%llu captured=%llu busy=%llu locked=%llu errors=%llu "
      "tails=%llu replaced=%llu)",
      reason, (unsigned long long)posts_.load(), (unsigned long long)captured_.load(),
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
  {
    std::lock_guard<std::mutex> postGuard(postMutex_);
    previousHandle_ = 0;
  }
  readMode_ = mode;
  {
    std::lock_guard<std::mutex> guard(asyncMutex_);
    tail_.reset();
    asyncHandle_ = 0;
  }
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
  GumInvocationListener* listener = gum_make_call_listener(onPostEnter, nullptr, nullptr, nullptr);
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
