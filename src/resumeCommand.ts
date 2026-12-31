export type ResumeShell = 'posix' | 'powershell' | 'cmd' | 'unknown';

/** SHELL is useful on Unix; ComSpec alone does not identify a Windows terminal's shell. */
export function detectResumeShell(platform = process.platform, shell = process.env.SHELL): ResumeShell {
  if (platform === 'win32') return 'unknown';
  const name = shell?.split('/').at(-1);
  return name && ['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(name) ? 'posix' : 'unknown';
}

/** Null means show cwd/ID separately instead of claiming a safely copyable command. */
export function resumeCommand(cwd: string, sessionId: string, shell: ResumeShell = detectResumeShell()): string | null {
  if (/[\x00-\x1f\x7f]/.test(cwd + sessionId)) return null;
  let quote: (value: string) => string;
  switch (shell) {
    case 'posix': quote = value => "'" + value.replace(/'/g, "'\"'\"'") + "'"; break;
    case 'powershell': quote = value => "'" + value.replace(/'/g, "''") + "'"; break;
    case 'cmd':
      // Expansion depends on cmd /V and batch-vs-interactive invocation. Refuse ambiguous inputs.
      if (/["%!^&|<>]/.test(cwd + sessionId) || /\\$/.test(cwd) || /\\$/.test(sessionId)) return null;
      quote = value => `"${value}"`;
      break;
    default: return null;
  }
  return `atomix -C ${quote(cwd)} --resume ${quote(sessionId)}`;
}
