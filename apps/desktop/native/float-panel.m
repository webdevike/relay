// The floating assistants' panels (src/main/float) must take clicks without bringing Relay to the
// front. Electron's `type: 'panel'` adds NSWindowStyleMaskNonactivatingPanel only through a
// styleMask getter, after the window was made, so the window server never learns the panel must not
// activate its app: a click in it makes Relay the active app (electron/electron#53889, seen here as
// focus-guard PASS lines while Isaac clicked the prototype). AppKit's -_setPreventsActivation: sets
// that flag. It is private, so it is looked up at run time and a macOS without it is a no-op.
//
// A Node-API addon with no headers: the handful of napi_* functions it calls are declared below and
// resolved from the Electron process when it loads (-undefined dynamic_lookup).
// Built by scripts/build-native.mjs into resources/native/float-panel.node.
#import <AppKit/AppKit.h>
#import <objc/message.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

extern napi_status napi_get_cb_info(napi_env env, napi_callback_info info, size_t *argc,
                                    napi_value *argv, napi_value *this_arg, void **data);
extern napi_status napi_get_buffer_info(napi_env env, napi_value value, void **data,
                                        size_t *length);
extern napi_status napi_get_boolean(napi_env env, bool value, napi_value *result);
extern napi_status napi_create_function(napi_env env, const char *name, size_t length,
                                        napi_callback cb, void *data, napi_value *result);
extern napi_status napi_set_named_property(napi_env env, napi_value object, const char *name,
                                           napi_value value);

/** preventActivation(handle: Buffer): boolean. `handle` is getNativeWindowHandle() (an NSView*). */
static napi_value PreventActivation(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  void *data = NULL;
  size_t length = 0;
  bool done = false;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == 0 && argc == 1 &&
      napi_get_buffer_info(env, argv[0], &data, &length) == 0 && length >= sizeof(void *)) {
    NSView *view = (__bridge NSView *)(*(void **)data);
    NSWindow *window = view.window;
    SEL prevent = NSSelectorFromString(@"_setPreventsActivation:");
    if (window != nil && [window respondsToSelector:prevent]) {
      ((void (*)(id, SEL, BOOL))objc_msgSend)(window, prevent, YES);
      done = true;
    }
  }
  napi_value result = NULL;
  napi_get_boolean(env, done, &result);
  return result;
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env,
                                                                          napi_value exports) {
  napi_value fn = NULL;
  if (napi_create_function(env, "preventActivation", SIZE_MAX, PreventActivation, NULL, &fn) == 0) {
    napi_set_named_property(env, exports, "preventActivation", fn);
  }
  return exports;
}
