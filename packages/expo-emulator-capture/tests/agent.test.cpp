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
std::atomic<bool> encodedInvalidated{false};
bool dropFirstForced=false;
H264Encoder::ErrorSink encoderError;
class FakeEncoder final : public H264Encoder {
 public:
  bool configure(const EncoderConfig&,std::string&) override { return true; }
  bool encode(const CapturedFrame& f,uint64_t,bool force,std::string&) override { encodedWidth=f.width; if(f.width==77)encodedInvalidated=true; if(force && ++forcedFrames==1 && dropFirstForced)encoderError("forced output lost"); return true; }
  void invalidate() override {}
  bool hardware() const override { return false; }
  const std::string& encoderId() const override { static const std::string id="fixture"; return id; }
};
std::unique_ptr<H264Encoder> createH264Encoder(H264Encoder::Sink, H264Encoder::ErrorSink onError) {encoderError=std::move(onError); return std::make_unique<FakeEncoder>(); }
}
struct Source : expo_capture::FrameSource {
 std::function<void(uint32_t)> during;
 bool capture(uint32_t h, expo_capture::CapturedFrame& out, expo_capture::CaptureError&) override {
  out.width=int(h); out.height=100;
  if(during) during(h);
  return true;
 }
 bool gpuUnavailable() const override { return false; }
};
int main() {
 using namespace expo_capture;
 Agent a; auto source=std::make_unique<Source>(); auto* s=source.get(); a.frames_=std::move(source);
 a.readMode_=ReadMode::Post; a.slots_[0].active=true; a.slots_[0].generation=1;
 s->during=[&](uint32_t h){ if(h==1) a.onPost(2,true); };
 PendingFrame old; bool copied=a.captureNow(old);
 assert(copied && old.frame.width==1 && a.slots_[0].pending.back().frame.width==2 && old.ptsUs<a.slots_[0].pending.back().ptsUs);
 a.slots_[0].pending.clear(); a.slots_[0].pacer.nextUs=0;
 s->during=[&](uint32_t){ a.slots_[0].generation++; };
 a.onPost(3,true); assert(a.slots_[0].pending.empty());
 auto connection=std::make_unique<Connection>(); connection->generation=1; connection->role=0; connection->slot=0;
 Connection* consumer=connection.get(); a.connections_.push_back(std::move(connection)); a.slots_[0].generation=1;
 a.sendRecord(1,kKeyFrame,100,100,60,nullptr,kMaxPayloadBytes+1,1,false);
 const uint8_t delta=1;
 a.sendRecord(1,kFrame,100,100,60,&delta,1,2,true);
 assert(consumer->dropUntilKey && a.slots_[0].keyNeededByOutput && consumer->output.empty());
 a.sendRecord(1,kKeyFrame,100,100,60,&delta,1,3,false);
 a.sendRecord(1,kFrame,100,100,60,&delta,1,4,true);
 assert(!consumer->dropUntilKey && consumer->output.size()==2);
 // A delayed older post cannot overwrite newer pixels or their metadata. Exercise the
 // real retention boundary directly: probing postMutex_ with try_lock can itself make
 // capturePost's one-shot try_lock fail, leaving the old coordination loop spinning forever.
 Agent ordered;
 {
  std::lock_guard<std::mutex> guard(ordered.asyncMutex_);
  uint64_t newer=ordered.rememberTail(20,200,{2,3},200);
  uint64_t older=ordered.rememberTail(10,100,{1,0},100);
  assert(newer && !older);
  assert(ordered.tailPts_==200 && ordered.tailGenerations_[0]==2 && ordered.tailGenerations_[1]==3);
  auto retained=ordered.tail_.takeIfDue(200+LagTail::delayUs);
  assert(retained && retained->handle==20 && retained->postUs==200);
 }
 // A new recording must not inherit the previous stream post's old timestamp.
 for (ReadMode mode : {ReadMode::Lag, ReadMode::LagAsync}) {
  Agent joined; joined.frames_=std::make_unique<Source>(); joined.readMode_=mode;
  joined.slots_[0].active=true; joined.slots_[0].generation=11;
  joined.onPost(40,true);
  joined.previousPts_=1; // An image posted before a long static interval.
  joined.slots_[1].active=true; joined.slots_[1].generation=22;
  joined.slots_[1].pacer.nextUs=0;
  joined.onPost(41,true); // The recording joins before its first on-demand read.
  assert(joined.slots_[1].pending.empty());
  assert(joined.slots_[1].pacer.nextUs==0 && "old pixels must not consume new-role budget");
  if (mode==ReadMode::LagAsync) {
   assert(joined.asyncHandle_==40 && joined.asyncGenerations_[1]==0 && !joined.asyncTake_[1]);
  } else {
   assert(joined.slots_[0].pending.back().frame.width==40);
  }
  auto tail=joined.tail_.takeIfDue(int64_t(joined.clockUs())+LagTail::delayUs);
  assert(tail); joined.captureTail(*tail,tail->postUs+LagTail::delayUs);
  assert(joined.slots_[1].pending.size()==1);
  assert(joined.slots_[1].pending.back().frame.width==41 && joined.slots_[1].pending.back().ptsUs>1);
 }
 // The pending final pixels outrank an on-demand K for each role, including in-flight reads.
 for (auto mode : {ReadMode::Post,ReadMode::Lag,ReadMode::LagAsync}) {
  Agent lag; lag.readMode_=mode; lag.frames_=std::make_unique<Source>(); latest=20;
  for(auto& state:lag.slots_){state.active=true;state.generation=1;state.pacer.nextUs=1e12;}
  lag.onPost(22,true);
  PendingFrame stale;
  for(int role=0;role<kMaxConsumers;role++) assert(!lag.captureNow(stale,role));
  {std::lock_guard<std::mutex> guard(lag.asyncMutex_);lag.tail_.takeIfDue(2'000'000);}
  for(int role=0;role<kMaxConsumers;role++) assert(!lag.captureNow(stale,role));
 }
 pid_t child=fork();assert(child>=0);
 if(child==0){
  auto* retry=new Agent;retry->frames_=std::make_unique<Source>();retry->readMode_=ReadMode::Post;
  retry->slots_[0].active=true;retry->slots_[0].generation=1; latest=40;
  dropFirstForced=true;forcedFrames=0;
  std::thread([retry]{retry->encoderLoop(0);}).detach();retry->onPost(40,true);
  for(int n=0;n<200 && forcedFrames<2;n++)std::this_thread::sleep_for(std::chrono::milliseconds(2));
  _exit(forcedFrames>=2?0:1);
 }
 int status=0;waitpid(child,&status,0);assert(WIFEXITED(status)&&WEXITSTATUS(status)==0);
 // The renderer lock and encoder mutex cannot form a cycle during a recording's K.
 child=fork();assert(child>=0);
 if(child==0){
  alarm(2);Agent lockAgent;lockAgent.readMode_=ReadMode::Post;lockAgent.frames_=std::make_unique<Source>();
  lockAgent.slots_[0].active=true;lockAgent.slots_[0].generation=1;
  modelRendererLock=true;handleReadEntered=false;rendererLock.lock();
  std::thread reader([&]{PendingFrame f;lockAgent.captureNow(f);});
  for(int n=0;n<200 && !handleReadEntered;n++)std::this_thread::sleep_for(std::chrono::milliseconds(2));
  if(!handleReadEntered)_exit(2);
  lockAgent.onPost(2,false);rendererLock.unlock();reader.join();_exit(0);
 }
 waitpid(child,&status,0);assert(WIFEXITED(status)&&WEXITSTATUS(status)==0);
 // A repaint during an on-demand read invalidates that worker-local frame too.
 child=fork();assert(child>=0);
 if(child==0){
  auto* local=new Agent;local->readMode_=ReadMode::Post;local->slots_[0].active=true;local->slots_[0].generation=1;local->slots_[0].keyRequested=true;
  auto reader=std::make_unique<Source>();reader->during=[&](uint32_t h){if(h==77){latest=78;local->onPost(78,false);}};
  local->frames_=std::move(reader);latest=77;encodedWidth=0;encodedInvalidated=false;
  std::thread([local]{local->encoderLoop(0);}).detach();
  for(int n=0;n<200 && encodedWidth!=78;n++)std::this_thread::sleep_for(std::chrono::milliseconds(2));
  _exit(encodedWidth==78 && !encodedInvalidated?0:1);
 }
 waitpid(child,&status,0);assert(WIFEXITED(status)&&WEXITSTATUS(status)==0);
 char dir[]="/tmp/capture-test-XXXXXX"; char* made=mkdtemp(dir); assert(made);
 std::string path=std::string(dir)+"/agent.sock", error;
 Agent socketAgent; socketAgent.frames_=std::make_unique<Source>(); socketAgent.g_.getFB=[]()->void*{return nullptr;};
 bool listening=socketAgent.listen(path,error); assert(listening);
 struct stat primary{}, recording{};
 assert(stat(path.c_str(),&primary)==0 && stat(recordingSocketPath(path).c_str(),&recording)==0);
 assert(primary.st_ino==recording.st_ino && primary.st_dev==recording.st_dev);
 sockaddr_un address{}; address.sun_family=AF_UNIX; strcpy(address.sun_path,path.c_str());
 auto connectClient=[&]{
   int fd=socket(AF_UNIX,SOCK_STREAM,0);
   int connected=connect(fd,reinterpret_cast<sockaddr*>(&address),sizeof(address)); assert(connected==0);
   socketAgent.accept(); return fd;
 };
 // Several consumers of each role take their own slots; none replaces another (two Hubs that
 // each stream and record).
 std::vector<int> clients; std::vector<uint64_t> owners;
 for (int i=0;i<kMaxConsumers;i++) {
   clients.push_back(connectClient());
   Connection& client=*socketAgent.connections_.back();
   client.requestedRole=i%2 ? kRoleRecording : kRoleStream;
   socketAgent.assignSlot(client,StreamSettings{});
   owners.push_back(client.generation);
 }
 assert(socketAgent.connections_.size()==size_t(kMaxConsumers));
 for (int i=0;i<kMaxConsumers;i++)
   assert(socketAgent.slots_[i].generation==owners[i] && socketAgent.slots_[i].active &&
          socketAgent.slots_[i].role==(i%2 ? kRoleRecording : kRoleStream) &&
          socketAgent.find(owners[i])->slot==i);
 // At the limit, a new consumer learns that capture is unavailable and closes; the others go on.
 int extra=connectClient();
 socketAgent.assignSlot(*socketAgent.connections_.back(),StreamSettings{});
 assert(socketAgent.connections_.size()==size_t(kMaxConsumers));
 for (int i=0;i<kMaxConsumers;i++) assert(socketAgent.slots_[i].generation==owners[i]);
 uint8_t header[kHeaderBytes]; size_t got=0;
 while (got<kHeaderBytes) { ssize_t n=read(extra,header+got,kHeaderBytes-got); assert(n>0); got+=size_t(n); }
 assert(readU32(header+16)==kReplaced);
 close(extra);
 // A consumer that closed behind a final command frees its slot for a reconnect at the limit.
 ssize_t sent=write(clients[0],"K",1); assert(sent==1); close(clients[0]);
 int retry=connectClient(); uint64_t newOwner=socketAgent.connections_.back()->generation;
 socketAgent.assignSlot(*socketAgent.connections_.back(),StreamSettings{});
 assert(socketAgent.slots_[0].generation==newOwner && socketAgent.connections_.size()==size_t(kMaxConsumers));
 for (int i=1;i<kMaxConsumers;i++) assert(socketAgent.slots_[i].generation==owners[i]);
 // A closed consumer frees only its own slot.
 socketAgent.disconnect(owners[1],"test");
 assert(!socketAgent.slots_[1].active && socketAgent.slots_[1].generation==0 && socketAgent.slots_[2].active);
 close(retry); for (int i=1;i<kMaxConsumers;i++) close(clients[i]);
 for (uint64_t owner : {newOwner,owners[2],owners[3]}) socketAgent.disconnect(owner,"test");
 close(socketAgent.listener_); close(socketAgent.socketLock_);
 unlink(recordingSocketPath(path).c_str()); unlink(path.c_str()); unlink((path+".lock").c_str());
 auto listener=[&](Agent& instance,const std::string& name){
  instance.frames_=std::make_unique<Source>(); instance.g_.getFB=[]()->void*{return nullptr;};
  assert(instance.listen(name,error));
 };
 // A neighboring file is never owned by the primary socket's lock.
 std::string collision=std::string(dir)+"/collision.sock", alias=recordingSocketPath(collision);
 int file=open(alias.c_str(),O_WRONLY|O_CREAT|O_EXCL,0600);assert(file>=0);
 assert(write(file,"keep",4)==4);close(file);
 Agent occupied;listener(occupied,collision);unlinkBoundSocket();
 struct stat preserved{};assert(lstat(alias.c_str(),&preserved)==0 && S_ISREG(preserved.st_mode));
 close(occupied.listener_);close(occupied.socketLock_);unlink(alias.c_str());unlink((collision+".lock").c_str());
 // Nor may exit delete a file that replaced an alias we did create.
 Agent replaced;listener(replaced,collision);unlink(alias.c_str());
 file=open(alias.c_str(),O_WRONLY|O_CREAT|O_EXCL,0600);assert(file>=0);close(file);
 unlinkBoundSocket();assert(lstat(alias.c_str(),&preserved)==0 && S_ISREG(preserved.st_mode));
 close(replaced.listener_);close(replaced.socketLock_);unlink(alias.c_str());unlink((collision+".lock").c_str());
 // The recording endpoint still fits when the primary uses 100 address bytes.
 std::string longPath=std::string(dir)+"/"+std::string(100-strlen(dir)-1,'x');
 Agent longAgent;listener(longAgent,longPath);
 assert(recordingSocketPath(longPath).size()<=longPath.size());
 assert(lstat(recordingSocketPath(longPath).c_str(),&preserved)==0 && S_ISSOCK(preserved.st_mode));
 unlinkBoundSocket();close(longAgent.listener_);close(longAgent.socketLock_);unlink((longPath+".lock").c_str());
 rmdir(dir);
 puts("real consumer-slot agent frame freshness, generation, decoder recovery and first-owner checks passed");
}
