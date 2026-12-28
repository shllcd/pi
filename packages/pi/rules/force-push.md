---
target: [tool:bash, tool:powershell]
match:
  type: regex
  pattern: '(?:^|[;&|]\s*)git(?:\s+-C\s+\S+)?\s+push\b[^;&|\n]*(?:--force(?![-\w])|\s-f(?:\s|$)|\s\+\S+)'
mode: block
---

Never run `git push` with `--force`, `-f`, or a forced refspec such as `+main`. Allow `--force-with-lease` and `--force-if-includes`. Ignore force-push text inside echo output, commit messages, and grep patterns.
