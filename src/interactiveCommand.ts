/** These commands need an interactive host; never forward them as model prompts. */
export function unsupportedInteractiveCommand(input: string): string | null {
  const command = /^\s*(\/(?:btw|diverge))(?=\s|$)/.exec(input)?.[1];
  return command ? `${command} requires an interactive TUI or REPL session; it is not supported by serve or print mode` : null;
}
