---
"@agentproto/app": patch
---

`packApp` refuses two files whose names differ only by how an accent is written (Unicode NFC and NFD), with the new code `duplicate-name`. Such a bundle could be made on Linux, and was then refused when opened.
