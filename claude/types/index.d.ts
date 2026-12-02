// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 avtc <tarasenkov@gmail.com>

// The session values session-owl keeps with the host ($.state): they outlive
// a fresh copy of the plugin inside a running session.

/** The session the plugin bound at its classic session start: a fresh copy
 *  that finds it set resumes that session (its session.start is the only
 *  start it hears). */
export type BoundSession = string;

declare module "claude-code" {
  interface PluginState {
    "session-owl": { boundSession: BoundSession };
  }
}
