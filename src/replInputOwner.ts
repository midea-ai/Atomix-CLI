export type ReplInputOwner = 'main' | 'interaction' | 'btw';

/** Nested asks restore their caller, including multiple questions in one interaction. */
export class ReplInputOwners {
  private frames: Array<{ owner: ReplInputOwner }> = [];
  get current(): ReplInputOwner { return this.frames.at(-1)?.owner ?? 'main'; }
  enter(owner: ReplInputOwner): () => void {
    const frame = { owner };
    this.frames.push(frame);
    return () => {
      const index = this.frames.indexOf(frame);
      if (index >= 0) this.frames.splice(index, 1);
    };
  }
}

/** Classify unsolicited lines; a live readline.question consumes its own answer first. */
export function replLineRoute(input: {
  text: string; owner: ReplInputOwner; prompting: boolean;
  branchReady: boolean; divergePending: boolean;
  btwMode?: boolean;
}): 'interaction' | 'btw' | 'diverge' | 'held' | 'ordinary' {
  if (input.owner === 'interaction') return 'interaction';
  if (input.btwMode || (input.branchReady && !input.prompting && /^\/btw(?:\s|$)/.test(input.text.trim()))) return 'btw';
  if (input.branchReady && !input.prompting && /^\/diverge(?:\s|$)/.test(input.text.trim())) return 'diverge';
  if (input.divergePending) return 'held';
  return 'ordinary';
}
