const fs = require("node:fs");
const path = require("node:path");
const {
  AndroidConfig,
  withAndroidColors,
  withAndroidManifest,
  withAndroidStyles,
  withAppBuildGradle,
  withDangerousMod,
  withMainActivity,
} = require("expo/config-plugins");

const EDGE_TO_EDGE_SETUP = `enableEdgeToEdge()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    super.onCreate(null)`;

const BRIDGE_REGISTRATION = `
    GracePredictiveBackBridge.attach(this)`;

function insertAfter(contents, anchor, insertion, description) {
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `withGraceAndroidNative: could not find ${description} in MainActivity. Update the plugin anchors.`,
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + insertion + contents.slice(end);
}

function upsertStyleItem(style, name, value) {
  style.item ??= [];
  const existing = style.item.find((item) => item.$?.name === name);
  if (existing) {
    existing._ = value;
  } else {
    style.item.push({ $: { name }, _: value });
  }
}

function withGraceMainActivity(config) {
  const predictiveBackEnabled = config.android?.predictiveBackGestureEnabled === true;

  return withMainActivity(config, (nextConfig) => {
    let contents = nextConfig.modResults.contents;
    if (nextConfig.modResults.language !== "kt") {
      throw new Error("withGraceAndroidNative: MainActivity must be Kotlin.");
    }

    if (!contents.includes("import androidx.activity.enableEdgeToEdge")) {
      contents = insertAfter(
        contents,
        "import android.os.Bundle",
        "\nimport androidx.activity.enableEdgeToEdge",
        "the android.os.Bundle import",
      );
    }

    if (!contents.includes("enableEdgeToEdge()")) {
      if (!contents.includes("super.onCreate(null)")) {
        throw new Error(
          "withGraceAndroidNative: could not find super.onCreate(null) in MainActivity. Update the plugin anchors.",
        );
      }
      contents = contents.replace("super.onCreate(null)", EDGE_TO_EDGE_SETUP);
    }

    if (predictiveBackEnabled && !contents.includes("GracePredictiveBackBridge.attach(this)")) {
      if (!contents.includes("import com.margelo.nitro.graceaudio.GracePredictiveBackBridge")) {
        contents = insertAfter(
          contents,
          "import android.os.Bundle",
          "\nimport com.margelo.nitro.graceaudio.GracePredictiveBackBridge",
          "the android.os.Bundle import",
        );
      }
      contents = insertAfter(
        contents,
        "super.onCreate(null)",
        BRIDGE_REGISTRATION,
        "the super.onCreate(null) call",
      );
    }

    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
}

function withGraceAndroidStyles(config) {
  return withAndroidStyles(config, (nextConfig) => {
    nextConfig.modResults.resources ??= {};
    nextConfig.modResults.resources.style ??= [];
    const styles = nextConfig.modResults.resources.style;

    const appTheme = styles.find((style) => style.$?.name === "AppTheme");
    if (!appTheme) {
      throw new Error("withGraceAndroidNative: AppTheme is missing from styles.xml.");
    }

    upsertStyleItem(appTheme, "editTextBackground", "@null");
    upsertStyleItem(appTheme, "android:editTextBackground", "@null");
    upsertStyleItem(appTheme, "android:windowLayoutInDisplayCutoutMode", "shortEdges");

    let splashTheme = styles.find((style) => style.$?.name === "Theme.App.SplashScreen");
    if (!splashTheme) {
      splashTheme = {
        $: { name: "Theme.App.SplashScreen", parent: "Theme.SplashScreen" },
        item: [],
      };
      styles.push(splashTheme);
    } else {
      splashTheme.$ = {
        ...splashTheme.$,
        name: "Theme.App.SplashScreen",
        parent: "Theme.SplashScreen",
      };
    }

    upsertStyleItem(splashTheme, "windowSplashScreenBackground", "@color/splashscreen_background");
    upsertStyleItem(splashTheme, "postSplashScreenTheme", "@style/AppTheme");
    upsertStyleItem(splashTheme, "android:windowLayoutInDisplayCutoutMode", "shortEdges");

    return nextConfig;
  });
}

function withGraceAndroidColors(config) {
  return withAndroidColors(config, (nextConfig) => {
    nextConfig.modResults = AndroidConfig.Colors.assignColorValue(nextConfig.modResults, {
      name: "splashscreen_background",
      value: "#ffffff",
    });
    return nextConfig;
  });
}

function withGraceAndroidNightColors(config) {
  return withDangerousMod(config, [
    "android",
    async (nextConfig) => {
      const nightDir = path.join(
        nextConfig.modRequest.platformProjectRoot,
        "app/src/main/res/values-night",
      );
      const colorsPath = path.join(nightDir, "colors.xml");
      fs.mkdirSync(nightDir, { recursive: true });

      const colorEntry = '  <color name="splashscreen_background">#0a0a0a</color>';
      if (fs.existsSync(colorsPath)) {
        const existing = fs.readFileSync(colorsPath, "utf8");
        if (existing.includes('name="splashscreen_background"')) {
          const updated = existing.replace(
            /<color\s+name="splashscreen_background"[^>]*>[^<]*<\/color>/,
            colorEntry.trim(),
          );
          fs.writeFileSync(colorsPath, updated, "utf8");
        } else if (existing.includes("</resources>")) {
          const updated = existing.replace("</resources>", `${colorEntry}\n</resources>`);
          fs.writeFileSync(colorsPath, updated, "utf8");
        } else {
          fs.writeFileSync(colorsPath, `<resources>\n${colorEntry}\n</resources>\n`, "utf8");
        }
      } else {
        fs.writeFileSync(colorsPath, `<resources>\n${colorEntry}\n</resources>\n`, "utf8");
      }

      return nextConfig;
    },
  ]);
}

function withGraceAppBuildGradle(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    const depLine = '    implementation("androidx.activity:activity-ktx:1.13.0")';
    if (!nextConfig.modResults.contents.includes("androidx.activity:activity-ktx")) {
      const anchor = 'implementation("com.facebook.react:react-android")';
      if (!nextConfig.modResults.contents.includes(anchor)) {
        throw new Error(
          "withGraceAndroidNative: could not find react-android dependency in app/build.gradle.",
        );
      }
      nextConfig.modResults.contents = nextConfig.modResults.contents.replace(
        anchor,
        `${anchor}\n${depLine}`,
      );
    }
    return nextConfig;
  });
}

function withGraceNetworkSecurityConfig(config) {
  config = withDangerousMod(config, [
    "android",
    async (nextConfig) => {
      const xmlDir = path.join(nextConfig.modRequest.platformProjectRoot, "app/src/main/res/xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      const xmlPath = path.join(xmlDir, "network_security_config.xml");
      fs.writeFileSync(
        xmlPath,
        `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">localhost</domain>
  </domain-config>
</network-security-config>
`,
        "utf8",
      );
      return nextConfig;
    },
  ]);

  return withAndroidManifest(config, (nextConfig) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(nextConfig.modResults);
    application.$["android:networkSecurityConfig"] = "@xml/network_security_config";
    return nextConfig;
  });
}

module.exports = function withGraceAndroidNative(config) {
  config = withGraceAppBuildGradle(config);
  config = withGraceMainActivity(config);
  config = withGraceAndroidStyles(config);
  config = withGraceAndroidColors(config);
  config = withGraceAndroidNightColors(config);
  config = withGraceNetworkSecurityConfig(config);
  return config;
};
