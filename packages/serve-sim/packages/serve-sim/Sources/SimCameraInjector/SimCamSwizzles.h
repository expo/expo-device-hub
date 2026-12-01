#pragma once

#import <AVFoundation/AVFoundation.h>

void SimCamInstallSwizzles(void);
/** NO until the fake session that owns the output has started, and again once it stops. */
BOOL SimCamOutputSessionIsRunning(AVCaptureOutput *output);
/** Interrupts running fake sessions when the feed goes away, and ends the interruption when it returns. Main thread. */
void SimCamSessionsFeedChanged(BOOL attached);
