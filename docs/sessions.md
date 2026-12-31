# Sessions and branches

Decide whether the next question should change the direction of your main task. Resume unfinished work, ask a short question on the side or explore another approach in a branch.

## Resume unfinished work

Run `atomix -r` in the same project and select a session, or use `atomix -r <sessionId>`. If others have edited the project since then, ask the agent to check the affected files again.

## Check a detail

While the main task runs, ask `/btw Why do we retry here?`. The side conversation uses committed context from the moment you asked and can only read and search files. Later messages in the main session do not update this snapshot.

Use `/btw --list` to revisit a question. Close the panel with `/btw --close` or stop a response with `/btw --cancel`. Side conversations are available in interactive sessions.

## Explore another approach

Use `/diverge` to branch the current conversation or `/diverge --pick` to choose an earlier checkpoint. The terminal switches to the child session and shows the command to resume the parent.

> Branches share a conversation starting point and the same working directory. Use separate Git worktrees for concurrent edits to the same files.

If a branch is waiting for tools to finish, cancel it with `/diverge --cancel`. Resolve [background tasks](tasks.md) first and stop goal mode with `/goal stop` if active.
