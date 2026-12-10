// @ts-check
const fs = require("node:fs");
const path = require("node:path");

const appConfig = fs.readFileSync(path.join(__dirname, "app.config.ts"), "utf8");
const version = appConfig.match(/version:\s*"([^"]+)"/)?.[1] ?? "0.1.0";
const majorVersion = version.match(/^(\d+)\./)?.[1] ?? "0";

module.exports = {
  nativeModuleSourceType: "files",
  extraSources: [
    { type: "contents", id: "appMajorVersion", contents: majorVersion },
    { type: "dir", filePath: "modules/grace-audio/android", reasons: ["graceAudioAndroid"] },
    { type: "dir", filePath: "modules/grace-store/android", reasons: ["graceStoreAndroid"] },
  ],
};
