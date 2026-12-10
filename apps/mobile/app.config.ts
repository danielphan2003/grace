import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Grace",
  slug: "grace",
  scheme: "grace",
  version: "0.1.0",
  icon: "./assets/icon.png",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  experiments: {
    reactCompiler: true,
  },
  android: {
    package: "me.c137.grace",
    versionCode: 26121007,
    predictiveBackGestureEnabled: true,
    permissions: [
      "android.permission.INTERNET",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
      "android.permission.POST_NOTIFICATIONS",
    ],
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon-foreground.png",
      monochromeImage: "./assets/adaptive-icon-monochrome.png",
      backgroundColor: "#0e121b",
    },
  },
  ios: {
    bundleIdentifier: "me.c137.grace",
    supportsTablet: true,
    infoPlist: {
      UIBackgroundModes: ["audio"],
    },
  },
  plugins: [
    "./plugins/withGraceAndroidNative.cjs",
    [
      "expo-splash-screen",
      {
        image: "./assets/splash-icon-light.png",
        imageWidth: 168,
        backgroundColor: "#ffffff",
        dark: {
          image: "./assets/splash-icon-dark.png",
          backgroundColor: "#0a0a0a",
        },
      },
    ],
  ],
};

export default config;
