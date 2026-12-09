#include "../src/native/agent.cpp"
#include <cassert>
#include <functional>
#include <sys/wait.h>

void* gum_invocation_context_get_nth_argument(GumInvocationContext*, unsigned) { return nullptr; }
void gum_init_embedded() {}
GumModule* gum_process_find_module_by_name(const char*) { return nullptr; }
GumInterceptor* gum_interceptor_obtain() { return nullptr; }
GumInvocationListener* gum_make_call_listener(GumInvocationCallback, GumInvocationCallback, gpointer, gpointer) { return nullptr; }
int gum_interceptor_attach(GumInterceptor*, void*, GumInvocationListener*, gpointer) { return -1; }
namespace expo_capture {
uint32_t latest = 1;
std::mutex rendererLock;
std::atomic<bool> modelRendererLock{false}, handleReadEntered{false};
std::string h264EncoderProblem() {return "";}
std::string resolveGfxstream(GumModule*, Gfxstream&) { return "fixture"; }
uint32_t lastPostedHandle(const Gfxstream&) {
 if(modelRendererLock){handleReadEntered=true;std::lock_guard<std::mutex> guard(rendererLock);return latest;}
 return latest;
}
bool colorBufferSize(const Gfxstream&, uint32_t, int&, int&) { return false; }
std::unique_ptr<FrameSource> createFrameSource(const Gfxstream&) { return nullptr; }
std::atomic<int> encodedWidth{0}, forcedFrames{0};
bool dropFirstForced = false;
H264Encoder::ErrorSink encoderError;
class FakeEncoder final : public H264Encoder {
 public:
  bool configure(int,int,int,int,int,std::string&) override { return true; }
  bool encode(const CapturedFrame& f,uint64_t,bool forced,std::string&) override {
   encodedWidth=f.width;
   if (forced && ++forcedFrames == 1 && dropFirstForced) encoderError("forced frame lost");
   return true;
  }
  void invalidate() override {}
  bool hardware() const override { return false; }
  const std::string& encoderId() const override { static const std::string id="fixture"; return id; }
};
std::unique_ptr<H264Encoder> createH264Encoder(H264Encoder::Sink, H264Encoder::ErrorSink onError) { encoderError=std::move(onError); return std::make_unique<FakeEncoder>(); }
}
struct Source : expo_capture::FrameSource {
 std::function<void(uint32_t)> during;
 bool capture(uint32_t h, expo_capture::CapturedFrame& out, std::string&) override {
  out.width=int(h); out.height=100;
  if(during) during(h);
  return true;
 }
 bool gpuUnavailable() const override { return false; }
};
int main() {
 using namespace expo_capture;
 Agent a; auto source=std::make_unique<Source>(); auto* s=source.get(); a.frames_=std::move(source);
 a.active_=true; a.captureFps_=5; a.readMode_=ReadMode::Post;
 a.onPost(10,true); a.onPost(20,true);
 assert(a.pending_.size()==1 && a.pending_.back().frame.width==10);
 // No new post or keyframe request: retry the retained final post at the next slot.
 a.pending_.clear(); a.pacer_.nextUs=0;
 PendingFrame tail; bool captured=a.captureFinalPost(tail);
 assert(captured && tail.frame.width==20 && !a.finalPostPending_);
 a.pacer_.nextUs=0; a.finalHandle_=0;
 s->during=[&](uint32_t h){ if(h==1) a.onPost(2,true); };
 PendingFrame old; bool copied=a.captureNow(old);
 assert(copied && old.frame.width==1 && a.pending_.back().frame.width==2 && old.ptsUs<a.pending_.back().ptsUs);
 // The hook can run before the renderer publishes the new last-posted handle.
 // A keyframe read must defer to the pending post, including an in-flight tail.
 for (auto mode : {ReadMode::Lag, ReadMode::LagAsync}) {
  Agent lag; lag.readMode_=mode; lag.frames_=std::make_unique<Source>(); lag.active_=true;
  latest=20; lag.onPost(22,true);
  PendingFrame stale; assert(!lag.captureNow(stale));
  { std::lock_guard<std::mutex> guard(lag.asyncMutex_); lag.tail_.takeIfDue(1'000'000); }
  assert(!lag.captureNow(stale));
 }
 // The old generation cannot enqueue into a reconnect, even if it finishes later.
 a.pending_.clear(); a.pacer_.nextUs=0;
 s->during=[&](uint32_t){ a.generation_++; };
 a.onPost(3,true);
 assert(a.pending_.empty());
 a.clientGeneration_=1;
 a.sendRecord(1,kKeyFrame,100,100,60,nullptr,kMaxPayloadBytes+1,1,false);
 const uint8_t delta=1;
 a.sendRecord(1,kFrame,100,100,60,&delta,1,2,true);
 assert(a.dropUntilKey_ && a.keyNeededByOutput_ && a.output_.empty());
 a.sendRecord(1,kKeyFrame,100,100,60,&delta,1,3,false);
 a.sendRecord(1,kFrame,100,100,60,&delta,1,4,true);
 assert(!a.dropUntilKey_ && a.output_.size()==2);
 // Run the real encoder loop at 5 FPS: the final post arrives without another K or post.
 pid_t child=fork(); assert(child>=0);
 if(child==0) {
  Agent* timed=new Agent;
  timed->frames_=std::make_unique<Source>(); timed->active_=true; timed->captureFps_=5;
  timed->settings_.fps=5; timed->readMode_=ReadMode::Post;
  std::thread([timed]{timed->encoderLoop();}).detach();
  timed->onPost(10,true);
  for(int n=0;n<100 && encodedWidth!=10;n++) std::this_thread::sleep_for(std::chrono::milliseconds(2));
  if(encodedWidth!=10) _exit(1);
  timed->onPost(20,true);
  for(int n=0;n<200 && encodedWidth!=20;n++) std::this_thread::sleep_for(std::chrono::milliseconds(2));
  _exit(encodedWidth==20 ? 0 : 1);
 }
 int status=0; waitpid(child,&status,0); assert(WIFEXITED(status) && WEXITSTATUS(status)==0);
 // An asynchronous output loss must retain the forced keyframe request on a still screen.
 child=fork(); assert(child>=0);
 if(child==0) {
  auto* retry=new Agent; retry->frames_=std::make_unique<Source>();
  retry->active_=true; retry->captureFps_=60; retry->readMode_=ReadMode::Post; latest=40;
  forcedFrames=0; dropFirstForced=true;
  std::thread([retry]{retry->encoderLoop();}).detach();
  retry->onPost(40,true);
  for(int n=0;n<200 && forcedFrames<2;n++) std::this_thread::sleep_for(std::chrono::milliseconds(2));
  _exit(forcedFrames>=2 ? 0 : 1);
 }
 waitpid(child,&status,0); assert(WIFEXITED(status) && WEXITSTATUS(status)==0);
 // A worker read completing after a session reset cannot enter the new queue.
 child=fork(); assert(child>=0);
 if(child==0) {
  Agent* worker=new Agent;
  auto readSource=std::make_unique<Source>();
  std::atomic<bool> done{false};
  readSource->during=[&](uint32_t) {
    std::lock_guard<std::mutex> guard(worker->encodeMutex_);
    worker->generation_=2;
    PendingFrame fresh; fresh.frame.width=2; fresh.frame.height=100; fresh.ptsUs=100; fresh.generation=2;
    worker->pending_.push_back(std::move(fresh));
    done=true;
  };
  worker->frames_=std::move(readSource); worker->active_=true; worker->generation_=1;
  worker->asyncHandle_=1; worker->asyncPts_=1; worker->asyncGeneration_=1;
  std::thread([worker]{worker->captureLoop();}).detach();
  for(int n=0;n<100 && !done;n++) std::this_thread::sleep_for(std::chrono::milliseconds(2));
  std::this_thread::sleep_for(std::chrono::milliseconds(20));
  std::lock_guard<std::mutex> guard(worker->encodeMutex_);
  _exit(done && worker->pending_.size()==1 && worker->pending_.front().frame.width==2 ? 0 : 1);
 }
 waitpid(child,&status,0); assert(WIFEXITED(status) && WEXITSTATUS(status)==0);
 // Model the renderer's real lock: a lock-held hook must finish while K waits for it.
 child=fork(); assert(child>=0);
 if(child==0) {
  alarm(2); Agent lockAgent; lockAgent.readMode_=ReadMode::Post;
  lockAgent.active_=true; lockAgent.frames_=std::make_unique<Source>();
  modelRendererLock=true; handleReadEntered=false; rendererLock.lock();
  std::thread reader([&]{PendingFrame f;lockAgent.captureNow(f);});
  for(int n=0;n<200 && !handleReadEntered;n++)std::this_thread::sleep_for(std::chrono::milliseconds(2));
  if(!handleReadEntered)_exit(2);
  lockAgent.onPost(2,false);rendererLock.unlock();reader.join();_exit(0);
 }
 waitpid(child,&status,0); assert(WIFEXITED(status)&&WEXITSTATUS(status)==0);
 // Exercise the real accept path with two sockets: the second cannot evict the owner.
 char dir[]="/tmp/capture-test-XXXXXX"; char* made=mkdtemp(dir); assert(made);
 std::string path=std::string(dir)+"/agent.sock", error;
 Agent socketAgent;
 socketAgent.frames_=std::make_unique<Source>();
 socketAgent.g_.getFB=[]()->void*{return nullptr;};
 bool listening=socketAgent.listen(path,error); assert(listening);
 sockaddr_un address{}; address.sun_family=AF_UNIX; strcpy(address.sun_path,path.c_str());
 int first=socket(AF_UNIX,SOCK_STREAM,0);
 int connected=connect(first,reinterpret_cast<sockaddr*>(&address),sizeof(address)); assert(connected==0);
 socketAgent.accept(); int owner=socketAgent.client_;
 int second=socket(AF_UNIX,SOCK_STREAM,0);
 connected=connect(second,reinterpret_cast<sockaddr*>(&address),sizeof(address)); assert(connected==0);
 socketAgent.accept();
 uint8_t rejected[kHeaderBytes]; ssize_t readBytes=read(second,rejected,sizeof(rejected));
 assert(readBytes==kHeaderBytes && rejected[19]==kReplaced && socketAgent.client_==owner);
 close(second);
 ssize_t written=write(first,"K",1); assert(written==1); close(first);
 int retry=socket(AF_UNIX,SOCK_STREAM,0);
 connected=connect(retry,reinterpret_cast<sockaddr*>(&address),sizeof(address)); assert(connected==0);
 uint64_t oldGeneration=socketAgent.generation_; socketAgent.accept();
 assert(socketAgent.client_>=0 && socketAgent.generation_>oldGeneration);
 close(retry); socketAgent.disconnect("test"); close(socketAgent.listener_); close(socketAgent.socketLock_);
 unlink(path.c_str()); unlink((path+".lock").c_str()); rmdir(dir);
 puts("real agent final-post, frame order, generation, output recovery and ownership checks passed");
}
