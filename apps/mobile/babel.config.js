const path = require("node:path");

module.exports = function (api) {
  api.cache(true);
  const expoDir = path.dirname(require.resolve("expo/package.json"));
  const preset = require.resolve("babel-preset-expo", { paths: [expoDir, __dirname] });
  return {
    presets: [[preset, { unstable_transformImportMeta: true }]],
  };
};
