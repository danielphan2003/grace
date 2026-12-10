package com.margelo.nitro.graceaudio

import android.content.Context
import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfoProvider

internal object GraceAudioAppContext {
  @Volatile
  var applicationContext: Context? = null
}

class GraceAudioPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? {
    GraceAudioAppContext.applicationContext = reactContext.applicationContext
    return null
  }

  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    GraceAudioAppContext.applicationContext = reactContext.applicationContext
    return emptyList()
  }

  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider { emptyMap() }

  companion object {
    init {
      graceaudioOnLoad.initializeNative()
    }
  }
}
