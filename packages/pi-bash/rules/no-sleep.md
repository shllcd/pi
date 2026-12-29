---
target: [tool:bash, tool:powershell, tool:nu]
match:
  type: regex
  pattern: '(?:^|[\n;|&{(`])\s*(?:(?:then|do|else)\b\s*)?sleep(?=\s|$|[;&|)\n])'
mode: block
---

Never run `sleep` in a foreground shell call. For waiting or long-running work, start a background process with the `bash` tool (`background: true`) and let its completion message wake you. Background commands started through bash with `background: true` may include waits, but foreground calls must not block on `sleep`.
