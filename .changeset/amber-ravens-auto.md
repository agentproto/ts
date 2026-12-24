---
"@agentproto/driver-cli": minor
---

A cli driver tool can take its input on stdin: `metadata.cli.input: stdin` on an `implements[]` entry writes the whole tool input to the child's stdin as one JSON document, then closes it, so an input larger than one command-line argument (about 128 KiB on Linux, `E2BIG`) still reaches the script. `argv` stays the default and is unchanged.
