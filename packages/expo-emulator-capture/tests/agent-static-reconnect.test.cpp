// SDK-free regression: Session 1 streams handle 20 and ends. While no consumer is
// connected, the guest posts handle 21 (for example a fold, a rotation or a screen change in
// gRPC mode). The screen is then static. Does session 2 get a first frame?
// Real agent.cpp, real listen()/serve()/encoderLoop() threads, fake frame source and encoder.
#include "../src/native/agent.cpp"
#include <cassert>
#include <functional>

void* gum_invocation_context_get_nth_argument(GumInvocationContext*, unsigned) { return nullptr; }
void gum_init_embedded() {}
GumModule* gum_process_find_module_by_name(const char*) { return nullptr; }
GumInterceptor* gum_interceptor_obtain() { return nullptr; }
GumInvocationListener* gum_make_call_listener(GumInvocationCallback, GumInvocationCallback, gpointer, gpointer) { return nullptr; }
int gum_interceptor_attach(GumInterceptor*, void*, GumInvocationListener*, gpointer) { return -1; }
namespace expo_capture {
std::atomic<uint32_t> latest{20};
std::atomic<int> encodedWidth{0};
std::string h264EncoderProblem() {return "";}
std::string resolveGfxstream(GumModule*, Gfxstream&) { return "fixture"; }
uint32_t lastPostedHandle(const Gfxstream&) { return latest; }
bool colorBufferSize(const Gfxstream&, uint32_t, int&, int&) { return false; }
std::unique_ptr<FrameSource> createFrameSource(const Gfxstream&) { return nullptr; }
class FakeEncoder final : public H264Encoder {
 public:
#if defined(TEST_CAPTURE_ROLES)
  bool configure(const EncoderConfig&, std::string&) override { return true; }
#else
  bool configure(int, int, int, int, int, std::string&) override { return true; }
#endif
  bool encode(const CapturedFrame& f, uint64_t, bool, std::string&) override {
    encodedWidth = f.width;
    return true;
  }
  void invalidate() override {}
  bool hardware() const override { return false; }
  const std::string& encoderId() const override {
    static const std::string id = "fixture";
    return id;
  }
};
std::unique_ptr<H264Encoder> createH264Encoder(H264Encoder::Sink, H264Encoder::ErrorSink) {
  return std::make_unique<FakeEncoder>();
}
}  // namespace expo_capture
struct Source : expo_capture::FrameSource {
  bool capture(uint32_t h, expo_capture::CapturedFrame& out, expo_capture::CaptureError&) override {
    out.width = int(h);  // The frame width identifies the color buffer that was copied.
    out.height = 100;
    return true;
  }
  bool gpuUnavailable() const override { return false; }
};

static bool readFull(int fd, uint8_t* out, size_t size) {
  size_t got = 0;
  while (got < size) {
    pollfd p{fd, POLLIN, 0};
    if (poll(&p, 1, 2000) <= 0) return false;
    ssize_t n = read(fd, out + got, size - got);
    if (n <= 0) return false;
    got += size_t(n);
  }
  return true;
}

static int startConsumer(const std::string& path) {
  using namespace expo_capture;
  sockaddr_un address{};
  address.sun_family = AF_UNIX;
  strcpy(address.sun_path, path.c_str());
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (connect(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) return -1;
  uint8_t header[kHeaderBytes];
  if (!readFull(fd, header, kHeaderBytes) || readU32(header + 16) != kHello) return -1;
  std::vector<uint8_t> hello(readU32(header + 4));
  if (!readFull(fd, hello.data(), hello.size())) return -1;
  uint8_t settings[kSettingsCommandBytes] = {kCommandSettings};
  writeU32(settings + 1, 0);
  writeU32(settings + 5, 60);
  writeU32(settings + 9, 8'000'000);
  if (write(fd, settings, sizeof(settings)) != ssize_t(sizeof(settings))) return -1;
  return fd;
}

template <typename F>
static bool waitFor(F done, int ms) {
  for (int n = 0; n < ms / 5; n++) {
    if (done()) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  return done();
}

int main() {
  using namespace expo_capture;
  char dir[] = "/tmp/rv-static-XXXXXX";
  if (!mkdtemp(dir)) return 2;
  std::string path = std::string(dir) + "/agent.sock", error;
  auto* agent = new Agent;
  agent->frames_ = std::make_unique<Source>();
  agent->g_.getFB = []() -> void* { return nullptr; };
  if (pipe(agent->wakePipe_) != 0) return 2;  // initialize() normally creates it.
  fcntl(agent->wakePipe_[0], F_SETFL, O_NONBLOCK);
  fcntl(agent->wakePipe_[1], F_SETFL, O_NONBLOCK);
  if (!agent->listen(path, error)) return 2;
  std::thread([agent] { agent->serve(); }).detach();
#if defined(TEST_CAPTURE_ROLES)
  std::thread([agent] { agent->encoderLoop(0); }).detach();
  auto active = [&] {return agent->slots_[0].active.load();};
#else
  std::thread([agent] { agent->encoderLoop(); }).detach();
  auto active = [&] {return agent->active_.load();};
#endif

  // initialize() starts both workers in production, including lag-async on Linux.
  std::thread([agent] { agent->captureLoop(); }).detach();
  int first = startConsumer(path);
  if (first < 0 || !waitFor([&] { return active(); }, 1000)) return 2;
  agent->onPost(20, true);  // Render thread posts handle 20 while session 1 streams.
  if (!waitFor([] { return encodedWidth == 20; }, 1000)) return 2;
  printf("[repro] session 1 encoded handle %d\n", encodedWidth.load());

  // A post made with the renderer lock held is intentionally skipped by the hook.
  // An on-demand keyframe must still read the renderer's current static buffer.
  latest = 22;
  agent->onPost(22, false);
  encodedWidth = 0;
  uint8_t keyframe = kCommandKeyFrame;
  if (write(first, &keyframe, 1) != 1) return 2;
  if (!waitFor([] { return encodedWidth == 22; }, 2000)) {
    fprintf(stderr, "locked-post keyframe: FAILED (encoded handle %d)\n", encodedWidth.load());
    return 1;
  }
  printf("locked-post keyframe: passed\n");
  close(first);
  if (!waitFor([&] { return !active(); }, 1000)) return 2;

  const uint32_t next = 21;  // Control: the handle stays the same.
  latest = next;              // gfxstream's last-posted handle changes ...
  agent->onPost(next, true);  // ... while no consumer is connected, so capturePost returns early.
  std::this_thread::sleep_for(std::chrono::milliseconds(60));  // Static screen from here on.

  encodedWidth = 0;  // Session 2 must encode its own frame.
  int second = startConsumer(path);
  if (second < 0 || !waitFor([&] { return active(); }, 1000)) return 2;
  bool got = waitFor([&] { return encodedWidth == int(next); }, 2000);
  printf("static reconnect: %s (encoded handle %d)\n",got ? "passed" : "FAILED",encodedWidth.load());
  close(second);
  unlink(path.c_str());
  unlink((path + ".lock").c_str());
  rmdir(dir);
  fflush(stdout);
  _Exit(got ? 0 : 1);
}
