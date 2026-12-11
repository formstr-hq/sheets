// What differs between the website and the native (Capacitor) app.
//
// The app's WebView serves the same build from https://localhost, so anything that leaves the
// device (share links, the signer's app URL) must name the public site instead, and a download
// link does nothing there: files are written to the cache and handed to the share sheet.

import { Capacitor } from "@capacitor/core";
import { APP_URL } from "./constants";

export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

/** Browser extensions (NIP-07) only exist on the website; the app's WebView never has one. */
export function extensionLoginAvailable(): boolean {
  return !isNativeApp();
}

/** The origin links are built on: the page's own on the web, the public site in the app. */
export function publicOrigin(): string {
  if (typeof window === "undefined" || isNativeApp()) return APP_URL;
  return window.location.origin;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Saves a file the user asked for: a browser download, or the share sheet in the app (Save to Files, Drive, …). */
export async function saveFile(filename: string, blob: Blob): Promise<void> {
  if (!isNativeApp()) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  const [{ Filesystem, Directory }, { Share }] = await Promise.all([import("@capacitor/filesystem"), import("@capacitor/share")]);
  const written = await Filesystem.writeFile({ path: filename, data: await blobToBase64(blob), directory: Directory.Cache });
  try {
    await Share.share({ title: filename, files: [written.uri] });
  } catch (error) {
    // Closing the share sheet without picking anything is not an error.
    if (!/cancel/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
}

/**
 * Native-only start-up: status bar colours follow the theme, and links to the public site
 * (https://sheets.formstr.app/s/…#nkeys=…) opened from other apps land on the same route here.
 */
export async function initNativeApp(navigate: (path: string) => void): Promise<void> {
  if (!isNativeApp()) return;
  const [{ App }, { StatusBar, Style }, { SplashScreen }] = await Promise.all([
    import("@capacitor/app"),
    import("@capacitor/status-bar"),
    import("@capacitor/splash-screen"),
  ]);

  const paintStatusBar = () => {
    const dark = document.documentElement.dataset.theme === "dark";
    void StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light }).catch(() => {});
    if (Capacitor.getPlatform() === "android") {
      const color = getComputedStyle(document.body).getPropertyValue("--surface").trim() || (dark ? "#000000" : "#ffffff");
      void StatusBar.setBackgroundColor({ color }).catch(() => {});
    }
  };
  paintStatusBar();
  new MutationObserver(paintStatusBar).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  const open = (url: string) => {
    try {
      const target = new URL(url);
      if (target.origin !== new URL(APP_URL).origin) return;
      navigate(`${target.pathname}${target.search}${target.hash}`);
    } catch {
      // Not a URL we handle.
    }
  };
  void App.addListener("appUrlOpen", ({ url }) => open(url));
  const launch = await App.getLaunchUrl().catch(() => undefined);
  if (launch?.url) open(launch.url);

  // Android's back button walks the app's history, and leaves the app from the library.
  void App.addListener("backButton", ({ canGoBack }) => {
    if (canGoBack && window.location.pathname !== "/") window.history.back();
    else void App.minimizeApp();
  });

  await SplashScreen.hide().catch(() => {});
}
