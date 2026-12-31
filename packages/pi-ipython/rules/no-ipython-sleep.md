---
target: tool:ipython
match:
  type: regex
  pattern: '(?:\b(?:time|asyncio)\.sleep\s*\(|from\s+(?:time|asyncio)\s+import\s+sleep\b)'
mode: warn
---

Do not block inside an `ipython` call with `time.sleep(...)` or `asyncio.sleep(...)`. Start long-running or waiting work with `bash` and `background: true` so its completion message wakes the agent.
