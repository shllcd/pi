---
target: [tool:bash, tool:powershell]
match:
  type: regex
  pattern: '(?:^|[\n;|&{(`])\s*(?:(?:then|do|else)\b\s*)?(?:(?:tail|journalctl)\b[^;\n|&]*(?:\s-[A-Za-z]*[fF][A-Za-z]*\b|--follow(?:=\S+)?)|watch\b[^;\n|&]*\s+\S|docker(?:-compose|\s+compose)?\b[^;\n|&]*\blogs\b[^;\n|&]*(?:\s-[A-Za-z]*[fF][A-Za-z]*\b|--follow)|kubectl\b[^;\n|&]*\b(?:logs\b[^;\n|&]*(?:\s-[A-Za-z]*[fF][A-Za-z]*\b|--follow)|rollout\s+status\b|wait\b)|gh\s+(?:run\s+watch\b|pr\s+checks\b[^;\n|&]*--watch))'
mode: block
---

Never run a blocking follow or watch command (`tail -f`, `journalctl -f`, `docker logs -f`, `kubectl logs -f`, `kubectl rollout status`, `kubectl wait`, `gh run watch`, `gh pr checks --watch`, `watch`) in a foreground shell call. Start it as a background job with the `job` tool (`action: start`) so output streams live and one completion message wakes you; use `action: cancel` to stop it.
