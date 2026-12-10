// Real encoderLoop and output queues, with a failing encoder; no GPU or emulator.
// Each configure call blocks until the test releases it, avoiding timing assertions.
#include "../src/native/agent.cpp"
#include <cassert>

void* gum_invocation_context_get_nth_argument(GumInvocationContext*, unsigned) { return nullptr; }
void gum_init_embedded() {}
GumModule* gum_process_find_module_by_name(const char*) { return nullptr; }
GumInterceptor* gum_interceptor_obtain() { return nullptr; }
GumInvocationListener* gum_make_call_listener(GumInvocationCallback, GumInvocationCallback,
                                             gpointer, gpointer) { return nullptr; }
int gum_interceptor_attach(GumInterceptor*, void*, GumInvocationListener*, gpointer) { return -1; }

struct ConfigureGate {
  std::mutex mutex;
  std::condition_variable wake;
  int calls = 0;
  int released = 0;
  void waitFor(int count) {
    std::unique_lock<std::mutex> lock(mutex);
    assert(wake.wait_for(lock, std::chrono::seconds(4), [&] { return calls >= count; }));
  }
  void release(int count) {
    std::lock_guard<std::mutex> lock(mutex);
    released = count;
    wake.notify_all();
  }
};
// Agent threads are process-lifetime threads. Exit without destroying their fixtures.
static auto* gate = new ConfigureGate;

namespace expo_capture {
std::string resolveGfxstream(GumModule*, Gfxstream&) { return "no renderer in this test"; }
uint32_t lastPostedHandle(const Gfxstream&) { return 0; }
std::unique_ptr<FrameSource> createFrameSource(const Gfxstream&) { return nullptr; }
std::string h264EncoderProblem() { return ""; }
class FailingEncoder final : public H264Encoder {
 public:
  bool configure(const EncoderConfig&, std::string& error) override {
    std::unique_lock<std::mutex> lock(gate->mutex);
    const int call = ++gate->calls;
    gate->wake.notify_all();
    gate->wake.wait(lock, [&] { return gate->released >= call; });
    error = "NVENC session unavailable";
    return false;
  }
  bool encode(const CapturedFrame&, uint64_t, bool, std::string&) override { abort(); }
  void invalidate() override {}
  bool hardware() const override { return true; }
  const std::string& encoderId() const override {
    static const std::string id = "fixture";
    return id;
  }
};
std::unique_ptr<H264Encoder> createH264Encoder(H264Encoder::Sink, H264Encoder::ErrorSink) {
  return std::make_unique<FailingEncoder>();
}
}

int main() {
  using namespace expo_capture;
  auto* agent = new Agent;
  auto connection = std::make_unique<Connection>();
  connection->role = 0;
  connection->slot = 0;
  connection->generation = 1;
  agent->connections_.push_back(std::move(connection));
  agent->slots_[0].active = true;
  agent->slots_[0].generation = 1;
  uint64_t pts = 1;
  const auto offer = [&] {
    std::lock_guard<std::mutex> lock(agent->encodeMutex_);
    PendingFrame frame;
    frame.frame.width = frame.frame.height = 256;
    frame.frame.path = FramePath::Gpu;
    frame.ptsUs = pts++;
    frame.generations[0] = agent->slots_[0].generation;
    agent->slots_[0].pending.push_back(std::move(frame));
    agent->slots_[0].wake.notify_one();
  };
  const auto records = [&](size_t expected) {
    std::lock_guard<std::mutex> lock(agent->outputMutex_);
    const auto& output = agent->connections_[0]->output;
    assert(output.size() == expected && "one error per settings/connection attempt");
    for (const auto& record : output) {
      assert(readU32(record.bytes.data() + 16) == kConfigured);
      std::string json(record.bytes.begin() + kHeaderBytes, record.bytes.end());
      assert(json == "{\"encoderError\":\"NVENC session unavailable\"}");
    }
  };
  offer();
  std::thread([agent] { agent->encoderLoop(0); }).detach();
  gate->waitFor(1);
  for (int attempt = 1; attempt <= 2; attempt++) {
    offer();
    gate->release(attempt);
    gate->waitFor(attempt + 1);
  }
  // Call 3 is blocked: errors from calls 1 and 2 have both reached the real queue.
  records(1);
  {
    std::lock_guard<std::mutex> lock(agent->encodeMutex_);
    agent->slots_[0].settings.bitRate++;
    agent->slots_[0].settingsChanged = true;
  }
  offer();
  gate->release(3);
  gate->waitFor(4);
  offer();
  gate->release(4);
  gate->waitFor(5);
  records(2);  // Same error must reach a fresh settings attempt.
  {
    std::lock_guard<std::mutex> lock(agent->encodeMutex_);
    agent->slots_[0].generation = 2;
  }
  {
    std::lock_guard<std::mutex> lock(agent->outputMutex_);
    agent->connections_[0]->generation = 2;
    agent->connections_[0]->output.clear();
    agent->connections_[0]->outputBytes = 0;
  }
  offer();
  gate->release(5);
  gate->waitFor(6);
  offer();
  gate->release(6);
  gate->waitFor(7);
  records(1);  // Same error must also reach a new consumer generation.
  puts("NVIDIA configure errors are deduplicated and reset for settings/consumers");
  fflush(stdout);
  _Exit(0);
}
