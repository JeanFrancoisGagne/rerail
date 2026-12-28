#include <malloc.h>
#include <node_api.h>

static napi_value sample(napi_env env, napi_callback_info info) {
  struct mallinfo2 m = mallinfo2();
  napi_value result, field;
  napi_create_object(env, &result);
  napi_create_double(env, m.arena + m.hblkhd, &field);
  napi_set_named_property(env, result, "reserved", field);
  napi_create_double(env, m.uordblks + m.hblkhd, &field);
  napi_set_named_property(env, result, "used", field);
  napi_create_double(env, m.hblkhd, &field);
  napi_set_named_property(env, result, "mmapped", field);
  return result;
}
NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "mallinfo2", NAPI_AUTO_LENGTH, sample, NULL, &fn);
  return fn;
}
