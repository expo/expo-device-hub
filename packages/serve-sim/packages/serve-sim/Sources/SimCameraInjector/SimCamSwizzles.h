#pragma once

#import <AVFoundation/AVFoundation.h>

void SimCamInstallSwizzles(void);
/** NO until the fake session that owns the output has started, and again once it stops. */
BOOL SimCamOutputSessionIsRunning(AVCaptureOutput *output);
/** Interrupts running fake sessions when the feed goes away, and ends the interruption when it returns. Main thread. */
void SimCamSessionsFeedChanged(BOOL attached);
/** YES while the output belongs to a session that uses the fake camera. */
BOOL SimCamOutputIsOnFakeSession(AVCaptureOutput *output);
/** Swaps `orig` and `swiz` on `cls`, without changing a superclass that implements `orig`. */
BOOL SimCamSwizzleInstanceMethod(Class cls, SEL orig, SEL swiz);
