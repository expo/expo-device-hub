// Preloaded via DYLD_INSERT_LIBRARIES into simulator apps when the keychain capability is armed.
// Links only libSystem so system daemons stay unaffected; hooks UIApplication initialization in
// user apps to load libSimKeychain.dylib synchronously before the app reads its keychain.

#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <limits.h>
#include <objc/runtime.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "../ServeSimCapabilityLoader/startup-capability.h"

typedef id (*InitIMP)(id, SEL);
typedef void (*SetDelegateIMP)(id, SEL, id);

static struct {
  Class (*getClass)(const char *);
  Method *(*copyMethods)(Class, unsigned int *);
  SEL (*methodName)(Method);
  SEL (*selector)(const char *);
  IMP (*implementation)(Method);
  IMP (*replaceMethod)(Method, IMP);
} runtime;

static _Atomic(InitIMP) originalInit;
static _Atomic(SetDelegateIMP) originalSetDelegate;
static atomic_flag installed = ATOMIC_FLAG_INIT;
static char helperPath[PATH_MAX];
static dispatch_once_t loadOnce;

static void loadHelperOnce(void *context) {
  (void)context;
  if (helperPath[0] == '\0') return;
  void *handle = dlopen(helperPath, RTLD_NOW | RTLD_LOCAL);
  if (handle == NULL) {
    fprintf(stderr, "[serve-sim] keychain: could not load %s: %s\n", helperPath, dlerror());
    return;
  }
  // Synchronize pending writes and drain the mailbox once dyld has released its loader lock.
  void (*syncFn)(void) = (void (*)(void))dlsym(handle, "serve_sim_keychain_sync");
  if (syncFn) syncFn();
}

static void ensureKeychainLoaded(void) {
  dispatch_once_f(&loadOnce, NULL, loadHelperOnce);
}

static void ensureKeychainLoadedAsync(void *context) {
  (void)context;
  ensureKeychainLoaded();
}

static id wrappedInit(id self, SEL selector) {
  ensureKeychainLoaded();
  InitIMP original = atomic_load_explicit(&originalInit, memory_order_acquire);
  return original ? original(self, selector) : self;
}

static void wrappedSetDelegate(id self, SEL selector, id delegate) {
  ensureKeychainLoaded();
  SetDelegateIMP original = atomic_load_explicit(&originalSetDelegate, memory_order_acquire);
  if (original) original(self, selector, delegate);
}

// Inspect only cls itself so we never hook -[NSObject init] across every allocation.
static Method findOwnMethod(Class cls, const char *name) {
  if (!cls) return NULL;
  SEL target = runtime.selector(name);
  if (!target) return NULL;
  unsigned int count = 0;
  Method *methods = runtime.copyMethods(cls, &count);
  if (!methods) return NULL;
  Method found = NULL;
  for (unsigned int i = 0; i < count; i++) {
    if (runtime.methodName(methods[i]) == target) {
      found = methods[i];
      break;
    }
  }
  free(methods);
  return found;
}

static void initializeKeychainStartup(void) {
  if (atomic_flag_test_and_set(&installed)) return;
  const char *helper = getenv("SERVE_SIM_KEYCHAIN_HELPER");
  if (!helper || helper[0] != '/') return;
  int copied = snprintf(helperPath, sizeof helperPath, "%s", helper);
  if (copied <= 0 || (size_t)copied >= sizeof helperPath) {
    helperPath[0] = '\0';
    return;
  }

  runtime.getClass = dlsym(RTLD_DEFAULT, "objc_getClass");
  runtime.copyMethods = dlsym(RTLD_DEFAULT, "class_copyMethodList");
  runtime.methodName = dlsym(RTLD_DEFAULT, "method_getName");
  runtime.selector = dlsym(RTLD_DEFAULT, "sel_registerName");
  runtime.implementation = dlsym(RTLD_DEFAULT, "method_getImplementation");
  runtime.replaceMethod = dlsym(RTLD_DEFAULT, "method_setImplementation");

  if (runtime.getClass && runtime.copyMethods && runtime.methodName && runtime.selector &&
      runtime.implementation && runtime.replaceMethod) {
    Class uiApp = runtime.getClass("UIApplication");
    if (uiApp) {
      Method initMethod = findOwnMethod(uiApp, "init");
      if (initMethod) {
        atomic_store_explicit(
            &originalInit, (InitIMP)runtime.implementation(initMethod), memory_order_release);
        runtime.replaceMethod(initMethod, (IMP)wrappedInit);
      }
      Method setDelegateMethod = findOwnMethod(uiApp, "setDelegate:");
      if (setDelegateMethod) {
        atomic_store_explicit(&originalSetDelegate,
                              (SetDelegateIMP)runtime.implementation(setDelegateMethod),
                              memory_order_release);
        runtime.replaceMethod(setDelegateMethod, (IMP)wrappedSetDelegate);
      }
    }
  }

  dispatch_async_f(dispatch_get_main_queue(), NULL, ensureKeychainLoadedAsync);
}

SERVE_SIM_STARTUP_CAPABILITY(initializeKeychainStartup)
