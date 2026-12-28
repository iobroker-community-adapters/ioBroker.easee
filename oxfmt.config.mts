import config from "@iobroker/ox-config/oxfmt.config.mjs";

export default {
  ...config,
  printWidth: 80,
  tabWidth: 2,
  singleQuote: false,
  arrowParens: "always",
  ignorePatterns: [
    ...config.ignorePatterns,
    ".dev-server/",
    "admin/",
    "build/",
    // Keep the copied BLE gateway client aligned with upstream formatting.
    "src/lib/ble-gateway-client.ts",
  ],
};
