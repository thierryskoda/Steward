# Hook inventory

This inventory covers agent lifecycle and Git hooks defined by this repository. Provider settings, hook scripts, and Git configuration remain authoritative; a row here does not prove that an event fired. HTTP webhooks and application framework hooks are outside this inventory.

## Repository-owned hooks

No agent lifecycle or Git hook definition was found among this repository's tracked files on 2026-09-27.

User-global and ignored local bootstrap hooks may still run in a checkout. They are machine state, so this project file does not claim their installation or runtime behavior.

## Maintenance

When adding a hook, record its platform, event, purpose, tracked configuration, handler, and last verification. Read the effective configuration before calling it installed; run a bounded event canary before calling it runtime verified. Keep commands, private paths, payloads, and logs in their authoritative sources.
