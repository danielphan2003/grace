# Keep NitroUI, Nitrogen HybridObjects, and fbjni JNI bridge entrypoints.
-keep class com.margelo.nitro.** { *; }
-keep class com.margelo.nitroui.** { *; }
-keep class com.facebook.jni.** { *; }
-keep class com.facebook.proguard.annotations.** { *; }
-keep class me.c137.grace.** { *; }
-keep class rikka.shizuku.** { *; }
-keep class moe.shizuku.** { *; }

# Keep AndroidX / Compose / Media3 annotations and reflection metadata.
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,Exceptions,SourceFile,LineNumberTable
-keep class androidx.media3.** { *; }
-keep class org.chromium.net.** { *; }

# Keep Kotlin metadata and standard JNI native methods.
-keepclasseswithmembernames,includedescriptorclasses class * {
  native <methods>;
}

# Avoid false-positive missing-class warnings for optional OkHttp / Cronet / JVM backends.
-dontwarn org.bouncycastle.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn org.chromium.**
-dontwarn kotlin.annotations.jvm.**
-dontwarn kotlinx.serialization.**
-dontwarn javax.annotation.**
