# @agentproto/voice-qwen

## 0.1.3

### Patch Changes

- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- Updated dependencies [8f1f1ec]
- Updated dependencies [15c3bd6]
- Updated dependencies [7d5eddd]
- Updated dependencies [4ad456e]
- Updated dependencies [37c791d]
- Updated dependencies [79a81b3]
  - @agentproto/voice@1.0.0

## 0.1.2

### Patch Changes

- @agentproto/voice@0.5.2

## 0.1.1

### Patch Changes

- @agentproto/voice@0.5.1

## 0.1.0

### Minor Changes

- a65ca67: Add qwen-live (qwen-audio-3.1-live full-duplex sessions) to @agentproto/voice-qwen with a duplex capability descriptor, and register the qwen-live provider in the voice catalog
- d0eae9b: Add the Qwen voice provider for @agentproto/voice: qwen-realtime (speech-to-speech with qwen-audio-3.1-realtime-flash), with a duplex capability descriptor; register it in the voice catalog

### Patch Changes

- Updated dependencies [0223ee2]
- Updated dependencies [9161c34]
- Updated dependencies [a65ca67]
- Updated dependencies [d0eae9b]
- Updated dependencies [1f69a99]
  - @agentproto/voice@0.5.0
