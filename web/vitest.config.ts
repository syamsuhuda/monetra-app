import path from "node:path";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_BUILD_ID__: JSON.stringify("test-build-id"),
  },
  resolve: {
    alias: {
      "virtual:pwa-register/react": path.resolve(
        __dirname,
        "./src/test/pwaRegisterMock.ts",
      ),
    },
  },
  test: {
    environment: "jsdom",
    globals: false,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
