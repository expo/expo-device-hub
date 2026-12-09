// Compile with -fno-access-control to exercise the real agent's post/queue boundary.
// The renderer and driver are absent: only FrameSource is replaced with a fake.
#include "../src/native/agent.cpp"
#include <cassert>
#include <functional>

void* gum_invocation_context_get_nth_argument(GumInvocationContext*, unsigned) { return nullptr; }
void gum_init_embedded() {}
GumModule* gum_process_find_module_by_name(const char*) { return nullptr; }
GumInterceptor* gum_interceptor_obtain() { return nullptr; }
GumInvocationListener* gum_make_call_listener(GumInvocationCallback, GumInvocationCallback,
                                             gpointer, gpointer) { return nullptr; }
int gum_interceptor_attach(GumInterceptor*, void*, GumInvocationListener*, gpointer) { return -1; }

namespace expo_capture {
std::string resolveGfxstream(GumModule*, Gfxstream&) { return "no renderer in this test"; }
uint32_t lastPostedHandle(const Gfxstream&) { return 10; }
std::unique_ptr<FrameSource> createFrameSource(const Gfxstream&) { return nullptr; }
std::unique_ptr<H264Encoder> createH264Encoder(H264Encoder::Sink, H264Encoder::ErrorSink) {
  return nullptr;
}
std::string h264EncoderProblem() { return "no encoder in this test"; }
}

class FailingSource final : public expo_capture::FrameSource {
 public:
  bool capture(uint32_t, expo_capture::CapturedFrame& out, expo_capture::CaptureError& error) override {
    calls++;
    if (during) during();
    if (succeed) { out.width = out.height = 100; return true; }
    error.message = "renderer CUDA registration failed";
    error.kind = kind;
    return false;
  }
  bool gpuUnavailable() const override { return false; }
  expo_capture::CaptureFailure kind = expo_capture::CaptureFailure::Retryable;
  bool succeed = false;
  int calls = 0;
  std::function<void()> during;
};

void connect(expo_capture::Agent& a, int role, uint64_t generation) {
  using namespace expo_capture;
  auto connection = std::make_unique<Connection>();
  connection->slot = role;
  connection->requestedRole = role % kRoleCount;
  connection->generation = generation;
  a.connections_.push_back(std::move(connection));
  auto& state = a.slots_[role];
  state.role = role % kRoleCount;
  state.active = true;
  state.generation = generation;
  state.captureFailures = 0;
  state.announcedWidth = 720;
  state.announcedHeight = 1280;
  state.canvasWidth = 2076;
  state.canvasHeight = 2424;
}

void verifyError(const expo_capture::Connection& connection) {
  using namespace expo_capture;
  assert(connection.output.size() == 1);
  const auto& bytes = connection.output.front().bytes;
  assert(readU32(bytes.data() + 16) == kConfigured);
  assert(readU32(bytes.data() + 20) >= 1 && readU32(bytes.data() + 20) <= 4096);
  assert(readU32(bytes.data() + 24) >= 1 && readU32(bytes.data() + 24) <= 4096);
  assert(readU32(bytes.data() + 28) >= 1 && readU32(bytes.data() + 28) <= 120);
  std::string json(bytes.begin() + kHeaderBytes, bytes.end());
  assert(json.find("encoderError") != std::string::npos);
  assert(json.find("\"errorSource\":\"capture\"") != std::string::npos);
  assert(json.find("renderer CUDA registration failed") != std::string::npos);
}

int main() {
  using namespace expo_capture;
  Agent a;
  auto source = std::make_unique<FailingSource>();
  auto* fail = source.get();
  a.frames_ = std::move(source);
  a.readMode_ = ReadMode::Post;
  for (int slot = 0; slot < kMaxConsumers; slot++) connect(a, slot, uint64_t(slot + 1));
  auto post = [&] {
    for (auto& role : a.slots_) role.pacer.nextUs = 0;
    a.onPost(10, true);
  };
  // Missing/recycled buffers are transient and consume no registration budget.
  fail->kind = CaptureFailure::Transient;
  for (int n = 0; n < 35; n++) post();
  assert(a.slots_[0].captureFailures == 0 && a.slots_[0].active);
  fail->kind = CaptureFailure::Retryable;
  for (int n = 0; n < 29; n++) post();
  assert(a.connections_[0]->output.empty() && a.slots_[0].active);
  // A successful copy resets the budget for every role that shared it.
  fail->succeed = true;
  post();
  assert(a.slots_[0].captureFailures == 0 && a.slots_[1].captureFailures == 0);
  for (auto& role : a.slots_) role.pending.clear();
  fail->succeed = false;
  for (int n = 0; n < 30; n++) post();
  assert(!a.slots_[0].active && !a.slots_[1].active);
  for (const auto& connection : a.connections_) {
    verifyError(*connection);
    const uint32_t expectedWidth = connection->requestedRole == kRoleRecording ? 2076 : 720;
    assert(readU32(connection->output.front().bytes.data() + 20) == expectedWidth);
  }
  assert(readU32(a.connections_[0]->output.front().bytes.data() + 20) == 720);
  assert(readU32(a.connections_[1]->output.front().bytes.data() + 20) == 2076);
  const int stoppedAt = fail->calls;
  post();
  assert(fail->calls == stoppedAt);

  for (uint64_t generation = 1; generation <= kMaxConsumers; generation++)
    a.disconnect(generation, "fixture consumer closes on capture error");
  auto replacement = std::make_unique<Connection>();
  replacement->generation = kMaxConsumers + 1;
  auto* next = replacement.get();
  a.connections_.push_back(std::move(replacement));
  a.assignSlot(*next, StreamSettings{});
  assert(a.slots_[0].captureFailures == 0 && a.slots_[0].active);
  fail->succeed = true;
  post();
  assert(a.slots_[0].pending.size() == 1 && a.connections_[0]->output.empty());

  // Later sessions can retry. A known incompatible descriptor fails at once,
  // whether read from the hook, an idle tail or on demand.
  for (int path = 0; path < 3; path++) {
    Agent b;
    auto frameSource = std::make_unique<FailingSource>();
    frameSource->kind = CaptureFailure::Terminal;
    b.frames_ = std::move(frameSource);
    b.readMode_ = ReadMode::Post;
    connect(b, 0, uint64_t(100 + path));
    if (path == 0) b.onPost(10, true);
    else if (path == 1) {
      bool take[kMaxConsumers] = {}; take[0] = true;
      b.deliverTail(10, 0, take, b.generations(), 1);
    } else {
      b.slots_[0].announcedWidth = b.slots_[0].announcedHeight = 0;
      PendingFrame frame;
      assert(!b.captureNow(frame));
    }
    assert(!b.slots_[0].active);
    verifyError(*b.connections_[0]);
  }
  // Reads paced only for the stream cannot spend or reset the recording budget.
  for (int path = 0; path < 3; path++) {
    Agent mixed;
    auto frameSource = std::make_unique<FailingSource>();
    auto* source = frameSource.get();
    mixed.frames_ = std::move(frameSource);
    mixed.readMode_ = ReadMode::Post;
    connect(mixed, 0, 1000);
    connect(mixed, 1, 1001);
    mixed.slots_[1].fps = 1;
    mixed.slots_[1].pacer.previousFps = 1;
    mixed.slots_[1].pacer.nextUs = double(mixed.clockUs() + 10'000'000);
    mixed.slots_[1].captureFailures = 7;
    const auto read = [&] {
      mixed.slots_[0].pacer.nextUs = 0;
      if (path == 0) mixed.onPost(10, true);
      else if (path == 1) {
        bool take[kMaxConsumers] = {}; take[0] = true;
        mixed.deliverTail(10, 0, take, mixed.generations(), mixed.nextPts());
      } else {
        PendingFrame frame;
        mixed.captureNow(frame, 0);
      }
    };
    source->succeed = true;
    read();
    assert(mixed.slots_[1].captureFailures == 7 && "another role's success must not reset the budget");
    mixed.slots_[0].pending.clear();
    source->succeed = false;
    for (int n = 0; n < 30; n++) read();
    assert(!mixed.slots_[0].active);
    assert(mixed.slots_[1].active && mixed.slots_[1].captureFailures == 7);
    assert(mixed.connections_[1]->output.empty());
  }

  // An old failed read cannot stop or notify the next occupant of its role.
  Agent c;
  auto staleSource = std::make_unique<FailingSource>();
  staleSource->kind = CaptureFailure::Terminal;
  staleSource->during = [&] { c.slots_[0].generation = 999; };
  c.frames_ = std::move(staleSource);
  c.readMode_ = ReadMode::Post;
  connect(c, 0, 10);
  c.onPost(10, true);
  assert(c.slots_[0].active && c.connections_[0]->output.empty());
  puts("real NVIDIA agent reports terminal/bounded capture errors, resets on success and isolates generations");
}
