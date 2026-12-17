#import "SimCamFakes.h"
#import "SimCamFrameSource.h"
#import "SimCamLog.h"
#import "SimCamSwizzles.h"

#import <AVFoundation/AVFoundation.h>
#import <objc/runtime.h>
#include <unistd.h>

__attribute__((constructor))
static void SimCamInit(void) {
    @autoreleasepool {
        // Guard against a second copy of this dylib being dlopen()ed from another path
        // (e.g. dist/ vs vendor/ or another worktree). Static dispatch_once is per-image,
        // whereas sel_registerName() is uniqued process-wide by libobjc.
        const void *installedKey = (const void *)sel_registerName("simcam_injector_installed");
        @synchronized([AVCaptureDevice class]) {
            if (objc_getAssociatedObject([AVCaptureDevice class], installedKey) != nil) {
                simcam_log(@"SimCamInit skipped: another copy of libSimCameraInjector is already active");
                return;
            }
            objc_setAssociatedObject([AVCaptureDevice class], installedKey, @YES, OBJC_ASSOCIATION_RETAIN);
        }
        simcam_log(@"SimCamInit active in %@ (pid=%d)",
            NSBundle.mainBundle.bundleIdentifier ?: @"<unknown>", (int)getpid());
        SimCamReadMirrorModeFromEnv();
        SimCamInstallSwizzles();
        SimCamStartDeviceMonitor();
    }
}
