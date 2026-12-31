export type BtwCommand = { action: 'question'; question: string }
  | { action: 'tool'; index: number }
  | { action: 'open'; threadId?: string }
  | { action: 'list' | 'close' | 'cancel' };

export class BtwCommandError extends Error {}

export function parseBtwCommand(input: string): BtwCommand {
  const match = /^\/btw(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!match) throw new BtwCommandError('Expected /btw');
  const rest = (match[1] ?? '').trim();
  if (!rest) return { action: 'open' };
  if (rest === '--list') return { action: 'list' };
  if (rest === '--close') return { action: 'close' };
  if (rest === '--cancel') return { action: 'cancel' };
  const tool = /^--tool\s+([1-9]\d*)$/.exec(rest);
  if (tool && Number.isSafeInteger(Number(tool[1]))) return { action: 'tool', index: Number(tool[1]) };
  const open = /^--open\s+(\S+)$/.exec(rest);
  if (open) return { action: 'open', threadId: open[1] };
  const question = /^(?:--new|--)\s+([\s\S]+)$/.exec(rest);
  if (question) return { action: 'question', question: question[1] };
  if (rest.startsWith('--')) throw new BtwCommandError('Invalid /btw arguments');
  return { action: 'question', question: rest };
}
