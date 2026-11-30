# Developing Piko

These rules apply to human contributors, Codex and Claude. Keep [README.md](README.md) in sync with user-facing flows, commands and permissions.

## Product boundaries

- Keep the service local to the user. Ship the Vue 3 panel inside the Chrome extension. Do not bring back the chat website, an iframe-hosted chat, or the Mac menu-bar app.
- Use strict TypeScript and Vue components with `<script setup lang="ts">`. Do not replace a missing type with `any` or suppress a failing check. Validate external JSON, IPC messages, release metadata and filesystem paths at their boundaries.
- Authorize browser commands against the exact bound tab and session, and origin where appropriate. Do not silently switch tabs. Never log tokens, raw network payloads or user content.
- Inject MCP configuration and matching skills only into Piko-launched processes. Keep unrelated provider history out of Conversations. Preserve existing projects, conversations, edited skills and deleted-seed preferences.
- The macOS file bridge in `native/` runs through the system's `osascript`. Preserve native file selection and exact Finder drop paths. Never infer an absolute path from a browser filename.

## Design and interaction

- Follow the existing 8-bit visual language. Reuse the panel’s color tokens, monospace typography, pixel icons and Vue components. Do not introduce a separate visual system for one screen.
- Test at 320 px wide and at a wider panel size, including long titles, paths and errors. Keep primary actions visible, keyboard-accessible and understandable without color or animation. Respect reduced motion.
- Cover offline, connecting, empty, busy, success and failure states. Tell the user what to do next after a failure. Keep the real terminal as the input surface; adding context must not submit a prompt.

## Verification and release

- Exercise the changed flow end to end. For Bug: bind a tab, start capture, reproduce the error, stop, review, then attach or discard. Check the wrong-tab case, redaction, reconnection and that submission still requires Enter.
- Use a temporary `PIKO_NEXT_STORAGE`, synthetic transcripts, isolated home directory and disposable Chrome profile. Never install a native host into the user's real home during tests, connect to their Chrome profile or interrupt live terminals.
- Run typecheck, lint, unit tests and the relevant browser/installer checks listed in the README. For a UI change, inspect the built extension at narrow and wide sizes. Report which scenarios passed, what was mocked and what was not tested.
- Keep the manifest key stable. Coordinate archive changes with both the installer and updater. Test both architectures, invalid downloads and active-session protection. Never push, tag or publish without explicit authorization.
