import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Grace",
  slug: "grace",
  scheme: "grace",
  version: "0.1.0",
  orientation: "portrait",
  userInterfaceStyle: "dark",
  android: {
    package: "me.c137.grace",
    adaptiveIcon: {
      backgroundColor: "#0d0f12",
    },
  },
  ios: {
    bundleIdentifier: "me.c137.grace",
    supportsTablet: true,
  },
};

export default config;
