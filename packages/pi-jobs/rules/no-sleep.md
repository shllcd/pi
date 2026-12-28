---
target: [tool:bash, tool:powershell]
match:
  type: regex
  pattern: '(?:^|[\n;|&{(`])\s*(?:(?:then|do|else)\b\s*)?sleep(?=\s|$|[;&|)\n])'
mode: block
---

Never run `sleep` in a foreground shell call. For waiting or long-running work, start a background job with the `job` tool (`action: start`) and let its completion message wake you; inspect running jobs with `action: logs`. Background commands started through `job` may include waits, but foreground calls must not block on `sleep`.
