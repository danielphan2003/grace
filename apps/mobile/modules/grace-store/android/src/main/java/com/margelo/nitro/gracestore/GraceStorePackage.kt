package com.margelo.nitro.gracestore

import android.content.Context
import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfoProvider

internal object GraceStoreAppContext {
  @Volatile
  var applicationContext: Context? = null
}

class GraceStorePackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? {
    GraceStoreAppContext.applicationContext = reactContext.applicationContext
    return null
  }

  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    GraceStoreAppContext.applicationContext = reactContext.applicationContext
    return emptyList()
  }

  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider { emptyMap() }

  companion object {
    init {
      gracestoreOnLoad.initializeNative()
    }
  }
}
