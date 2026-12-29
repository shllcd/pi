---
target: tool:bash
match:
  type: regex
  pattern: '(?:^|[\n;|&{(`])\s*(?:(?:then|do|else|exec)\b\s*)?(?:\w+=\S*\s+)*(?:[\w./-]*/)?python(?:3(?:\.\d+)?)?\s+(?:(?:-\s+)?<<-?\s*[''"]?[A-Za-z_][A-Za-z0-9_]*[''"]?|(?:-[A-Za-z]+\s+)*-[A-Za-z]*c(?:\s|$)|-(?:\s|$))'
mode: block
---

Never run Python inline in a bash call with `python3 -c`, a heredoc (`python3 - <<'PY'`), or stdin (`python3 -`). Use the `ipython` tool for every Python script, data analysis, and data transformation; variables, imports, and functions persist across calls. Saved `.py` scripts may run only as background processes through the bash tool (`background: true`).
