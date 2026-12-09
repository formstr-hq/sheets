import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "app.formstr.sheets",
  appName: "Formstr Sheets",
  // The same Vite build as the website (pnpm build). Run `pnpm cap:sync` after building.
  webDir: "dist",
  server: {
    // Served from https://localhost so WebCrypto, CompressionStream and workers have the secure context they need.
    androidScheme: "https",
  },
  plugins: {
    SplashScreen: {
      // platform.ts hides it once the app has started; this is only the fallback.
      launchShowDuration: 2000,
      backgroundColor: "#f7f4ef",
      showSpinner: false,
    },
    Keyboard: {
      // Shrink the WebView above the keyboard so the cell being edited stays visible.
      resize: "native",
    },
  },
};

export default config;
