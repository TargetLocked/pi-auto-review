import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createAutoReviewExtension } from "./extension";

/** Codex-style auto review as a pi-permission-system authorizer link. */
export default function autoReviewExtension(pi: ExtensionAPI): void {
  createAutoReviewExtension(pi);
}
