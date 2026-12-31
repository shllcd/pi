---
target: tool:bash
match:
  type: regex
  pattern: '(?:^|[\n;|&{(`])\s*(?:(?:then|do|else)\b\s*)?(?:(?:sudo|command|env)\s+)?(?:(?:cat\b(?=[^;\n|&]*>)[^;\n|&]*?)|(?:tee\b[^;\n|&]*?))<<-?\s*[''"]?[A-Za-z_][A-Za-z0-9_]*[''"]?'
mode: warn
---

Prefer the `write` tool over `cat > file <<EOF` or `tee file <<EOF` heredoc writes. Heredoc writes are slower and more error-prone; use `write` for file creation and `edit` for changes.
