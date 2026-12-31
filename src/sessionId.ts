/** 允许:1–128 个字母 / 数字 / 点 / 下划线 / 连字符,不能是 . 或 ..;core 会把它拼进历史文件名 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id) && id !== '.' && id !== '..';
}

export function validateSessionId(id: string): void {
  if (!isValidSessionId(id)) {
    throw new Error(`invalid session id: ${JSON.stringify(id)} (only 1–128 letters, digits, dots, underscores and hyphens are allowed)`);
  }
}

