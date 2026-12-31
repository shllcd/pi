---
target: tool:bash
match:
  type: regex
  pattern: '(?:^|[\n;|&{(`])\s*(?:(?:then|do|else|exec)\b\s*)?(?:\w+=\S*\s+)*(?:[\w./-]*/)?node\s+(?:(?:-\s+)?<<-?\s*[''"]?[A-Za-z_][A-Za-z0-9_]*[''"]?|(?:-[A-Za-z]+\s+)*-[A-Za-z]*e(?:\s|$)|--eval(?:\s|=|$)|-(?:\s|$))'
mode: warn
---

Never run JavaScript inline in a bash call with `node - <<'JS'`, `node -e`, or `node --eval`. Use the `codemode` tool for JavaScript scripts, data transformations, and tool orchestration.
