/** Opt-in local timing; labels and elapsed time only, never conversation contents. */
export function resumeTimer(stage: string): () => void {
  if (process.env.ATOMIX_RESUME_PROFILE !== '1') return () => {};
  const started = performance.now();
  return () => { process.stderr.write(`[resume] ${stage} ${(performance.now() - started).toFixed(1)}ms\n`); };
}

export function measureResume<T>(stage: string, work: () => T): T {
  const end = resumeTimer(stage);
  try { return work(); } finally { end(); }
}
