import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Grace",
  slug: "grace",
  scheme: "grace",
  version: "0.1.0",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  experiments: {
    reactCompiler: true,
  },
  android: {
    package: "me.c137.grace",
    versionCode: 26121004,
    predictiveBackGestureEnabled: true,
    permissions: [
      "android.permission.INTERNET",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
      "android.permission.POST_NOTIFICATIONS",
    ],
    adaptiveIcon: {
      backgroundColor: "#0c0e11",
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
        backgroundColor: "#ffffff",
        dark: {
          backgroundColor: "#0a0a0a",
        },
      },
    ],
  ],
};

export default config;
