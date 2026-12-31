# Terminal commands

Type `/help` to see all commands. Start with these shortcuts.

| Input | Effect |
|---|---|
| `@path/to/file` | Reference a file (with path autocompletion; image extensions are sent as multimodal input automatically) |
| `!command` | Start the input with `!` or `！` to run the first line in the shell. Further lines of a multiline submission stay in the draft. Output stays local and out of the model context. |
| `/resume` `/clear` `/compact` | Switch session / clear context / compact context |
| `/diverge` | Create an independent branch at a complete conversation boundary and switch this terminal to it |
| `/btw <question>` | Start a read-only side conversation from committed context while the main task continues |
| `/skills` `/agents` `/mcp` `/marketplace` | Enable/disable components, list them, and the plugin marketplace |

## Choose the project

Run `atomix` in the project directory or use `atomix -C /path/to/project`. This selects the files and project history you work with. Check the directory before asking for changes.

## Stay in control

Press Esc to interrupt the current turn. Press Ctrl+B to let a long Bash command continue in the [background](tasks.md). Use Shift+Tab to switch [permission modes](permissions.md).

## Interface language

Use `atomix --lang en-US` for one run or `/lang zh-CN` followed by a restart to save your choice. Your rules and project instructions retain their original language.
