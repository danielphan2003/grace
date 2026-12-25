plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

android {
  val abiFiltersEnv =
    System.getenv("GRACE_ANDROID_ABI")
      ?.split(',')
      ?.map { it.trim() }
      ?.filter { it.isNotEmpty() }
      ?.ifEmpty { null }
      ?: listOf("arm64-v8a")

  namespace = "me.c137.grace"
  compileSdk = 36
  ndkVersion = "29.0.14206865"

  defaultConfig {
    applicationId = "me.c137.grace"
    minSdk = 28
    targetSdk = 36
    versionCode = providers.gradleProperty("graceVersionCode").orNull?.toInt() ?: 26122413
    versionName = providers.gradleProperty("graceVersionName").orNull ?: "0.5.38"
    ndk {
      abiFilters.clear()
      abiFilters.addAll(abiFiltersEnv)
    }
  }

  packaging {
    jniLibs {
      val allAbis = listOf("armeabi-v7a", "arm64-v8a", "x86", "x86_64")
      for (abi in allAbis) {
        if (abi !in abiFiltersEnv) {
          excludes += "lib/$abi/**"
        }
      }
    }
  }

  buildTypes {
    getByName("debug") {
      signingConfig = signingConfigs.getByName("debug")
    }
    getByName("release") {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro",
      )
      signingConfig = signingConfigs.getByName("debug")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
  implementation("androidx.core:core-ktx:1.17.0")
  testImplementation("junit:junit:4.13.2")
}
