#include <fbjni/fbjni.h>
#include <jni.h>

#include "gracestoreOnLoad.hpp"

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
  return facebook::jni::initialize(vm, [] { margelo::nitro::gracestore::registerAllNatives(); });
}
