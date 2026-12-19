# Vendored agent skills: mattpocock/skills

The skill folders listed below are copied byte for byte from
[mattpocock/skills](https://github.com/mattpocock/skills), pinned to commit
[`349eb107553f051004ac8fb48323ba4e0e804193`](https://github.com/mattpocock/skills/tree/349eb107553f051004ac8fb48323ba4e0e804193)
(2026-12-18). They are not maintained in this repository: to update them,
copy the same folders from a newer upstream commit and change the pin above.

| Skill             | Upstream path                        | Invocation                    |
| :---------------- | :----------------------------------- | :---------------------------- |
| `tdd`             | `skills/engineering/tdd`             | model or user                 |
| `to-spec`         | `skills/engineering/to-spec`         | user only (`/to-spec`)        |
| `to-tickets`      | `skills/engineering/to-tickets`      | user only (`/to-tickets`)     |
| `code-review`     | `skills/engineering/code-review`     | model or user                 |
| `diagnosing-bugs` | `skills/engineering/diagnosing-bugs` | model or user                 |
| `codebase-design` | `skills/engineering/codebase-design` | model or user (used by `tdd`) |

Notes:

- No hooks, settings or permission changes are included. The only script is
  `diagnosing-bugs/scripts/hitl-loop.template.sh`, a non-executable template
  that prompts a human in the terminal; it makes no network calls and only
  runs if an agent copies and runs it.
- `to-spec`, `to-tickets` and `code-review` refer to an issue-tracker setup
  skill (`setup-matt-pocock-skills`) that is deliberately not vendored here.
- This project skill named `code-review` takes precedence over Claude Code's
  built-in `/code-review` in this repository.
- `agents/openai.yaml` files are upstream metadata for Codex and are kept
  unchanged.

## License

MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
