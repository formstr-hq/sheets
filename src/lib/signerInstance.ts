import { createSigner, type AndroidSignerPlugin } from "@formstr/signer";
import { Capacitor } from "@capacitor/core";
import { NostrSignerPlugin } from "nostr-signer-capacitor-plugin";
import { APP_NAME } from "./constants";
import { publicOrigin } from "./platform";

/** NIP-55 signer apps (Amber and the like) exist only in the Android app. */
export const nip55Available = Capacitor.getPlatform() === "android";

export const signerInstance = createSigner({
  appName: APP_NAME,
  appUrl: publicOrigin(),
  storageKeyPrefix: "formstr-sheets:signer:",
  // Only on Android: on the web the plugin's bridge injects a cross-origin element React 19 crashes on (as Calendar found).
  ...(nip55Available ? { androidSignerPlugin: NostrSignerPlugin as unknown as AndroidSignerPlugin } : {}),
});
