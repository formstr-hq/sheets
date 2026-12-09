import { createSigner } from "@formstr/signer";
import { APP_NAME } from "./constants";
import { publicOrigin } from "./platform";

export const signerInstance = createSigner({
  appName: APP_NAME,
  appUrl: publicOrigin(),
  storageKeyPrefix: "formstr-sheets:signer:",
});
