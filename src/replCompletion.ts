import type { ReplInputOwner } from './replInputOwner';

export function replCompletion(line: string, owner: ReplInputOwner, commands: string[], paths: (prefix: string) => string[]): [string[], string] {
  if (owner === 'interaction') return [[], line];
  if (owner === 'btw') return [[], line];
  if (line.startsWith('/') && !/\s/.test(line)) return [commands.filter(command => command.startsWith(line)), line];
  const at = /(?:^|\s)(@\S*)$/.exec(line);
  return at ? [paths(at[1].slice(1)).map(path => '@' + path), at[1]] : [[], line];
}
