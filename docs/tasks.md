# Background tasks

A test suite needs ten more minutes, and you have a new lead. You can keep the suite running while you investigate.

## Wait or continue working

Wait if your next decision depends on the exit code. If you can read other files in parallel, press Ctrl+B to move the command into the background. The agent receives a task ID and log path so it can check progress later.

The foreground wait defaults to 120 seconds. When that wait expires the command moves to the background. A `running` status means the test is still in progress. Check the final exit status before concluding that it passed.

## Decide who owns the process

| Goal | Action |
|---|---|
| Check task status | `/bashes list` |
| Stop a task | `/bashes kill <id>` |
| Keep a service running after the session | `/bashes detach <id>` |

Clearing or exiting a session normally stops its background tasks. Detach a service only when you are ready to manage it yourself. Resolve background tasks before [branching a session](sessions.md).
