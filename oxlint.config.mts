import config from "@iobroker/ox-config";

export default {
  ...config,
  ignorePatterns: [
    ...(config.ignorePatterns ?? []),
    ".dev-server/",
    ".vscode/",
    "*.test.js",
    "test/**/*.js",
    "*.config.mts",
    "build/",
    "admin/build/",
    "admin/admin.d.ts",
    "**/adapter-config.d.ts",
  ],
  rules: {
    ...config.rules,
    "jsdoc/require-param": "off",
  },
};
