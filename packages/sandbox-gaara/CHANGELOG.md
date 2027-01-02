# @agentproto/sandbox-gaara

## 0.1.0

### Minor Changes

- a8c696c: Add Gaara as a sandbox provider (`provider: "gaara"`, `GAARA_API_KEY`): boot, exec, binary-safe files, exposed ports, pause/reconnect, probe and teardown. The public address of a new VM can answer 404 for about 3 minutes, so a first boot can take that long.

### Patch Changes

- 38ddc60: Gaara: wait up to 15 minutes for a new VM's public address, and say so while it
  does not answer. A sandbox session still `starting` now shows the provider's
  boot lines as notices. Credential-shaped text is masked in them, and
  in a failed boot's message on the session and in a failed restart's. Box boot
  diagnostics are not kept in either. Cancelling a boot stops the wait at once and deletes the box.
- Updated dependencies [df431a7]
- Updated dependencies [1c55e02]
- Updated dependencies [fb66f34]
- Updated dependencies [bbfd90c]
- Updated dependencies [5151bc0]
- Updated dependencies [10c391f]
- Updated dependencies [c8c0304]
- Updated dependencies [70536fd]
- Updated dependencies [ca76392]
- Updated dependencies [989b37b]
- Updated dependencies [9ef9da3]
  - @agentproto/sandbox@1.2.0
