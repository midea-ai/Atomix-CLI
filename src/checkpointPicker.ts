import type { AtomixCore, CheckpointRef } from 'atomix-core';
import { t } from './i18n';

export interface CheckpointChoice { label: string; hint?: string; value: string }
export type CheckpointSelect = (title: string, choices: CheckpointChoice[]) => Promise<string | null | undefined>;
interface CheckpointGroup { points: CheckpointRef[]; summary: string; ordinal: number }
const kindKeys = {
  user_committed: 'cli.diverge.kind.user', tools_settled: 'cli.diverge.kind.tools',
  assistant_completed: 'cli.diverge.kind.completed', interrupted: 'cli.diverge.kind.interrupted', restored: 'cli.diverge.kind.restored',
  compacted: 'cli.diverge.kind.compacted',
} as const;

/** Groups only real persisted boundaries; never synthesizes lost pre-compaction turns. */
export async function pickDivergeCheckpoint(
  core: Pick<AtomixCore, 'listCheckpoints' | 'readCheckpoint' | 'getCurrentSessionId'>,
  select: CheckpointSelect, translate: typeof t = t,
): Promise<string | undefined> {
  const sessionId = core.getCurrentSessionId();
  const points = [...await core.listCheckpoints()].filter(point => point.recoverable !== false).sort((a, b) => a.historyRevision - b.historyRevision);
  if (points.some(point => point.sessionId !== sessionId)) throw new Error('Checkpoint session changed');
  const groups: CheckpointGroup[] = [];
  let ordinal = 0;
  for (const point of points) {
    if (!groups.length || point.kind === 'user_committed') {
      if (point.kind === 'user_committed') ordinal++;
      groups.push({ points: [], summary: '', ordinal });
    }
    groups.at(-1)!.points.push(point);
  }
  for (const group of groups) {
    const snapshot = await core.readCheckpoint(group.points[0].checkpointId);
    if (snapshot.sessionId !== sessionId) throw new Error('Checkpoint session changed');
    for (const message of [...snapshot.messages].reverse()) {
      if (message.type !== 'user') continue;
      const content = message.message.content;
      const text = typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text).join(' ');
      if (text.trim()) { group.summary = text.replace(/\s+/g, ' ').slice(0, 160); break; }
    }
    group.summary ||= translate('cli.diverge.noUserText');
  }
  const current = () => { if (core.getCurrentSessionId() !== sessionId) throw new Error('Checkpoint session changed'); };
  while (true) {
    current();
    const choice = await select(translate('cli.diverge.pick'), [
      ...groups.map((group, index) => ({ value: String(index),
        label: `${group.ordinal ? translate('cli.diverge.savedTurn', { n: group.ordinal }) : translate('cli.diverge.historyStart')} · ${group.summary}`,
        hint: translate('cli.diverge.expandBoundaries', { count: group.points.length }),
      })).reverse(),
      { label: translate('cli.tui.cancel'), value: '' },
    ]);
    current();
    if (!choice) return undefined;
    const group = groups[Number(choice)];
    if (!group) return undefined;
    const ordered = [...group.points].reverse();
    // Completed reply is the default; tool boundaries remain explicitly selectable.
    const completed = ordered.findIndex(point => point.kind === 'assistant_completed');
    if (completed > 0) ordered.unshift(...ordered.splice(completed, 1));
    const picked = await select(group.summary, [
      ...ordered.map(point => ({ value: point.checkpointId,
        label: `${new Date(point.createdAt).toLocaleString()} · ${translate(kindKeys[point.kind])}`,
        hint: `${point.checkpointId} · ${translate(point.continuation === 'awaiting_model' ? 'cli.diverge.continueModel' : 'cli.diverge.awaitUser')}`,
      })),
      { label: translate('cli.diverge.back'), value: 'back' },
      { label: translate('cli.tui.cancel'), value: '' },
    ]);
    current();
    if (picked === 'back') continue;
    return ordered.some(point => point.checkpointId === picked) ? picked! : undefined;
  }
}
