import * as os from 'os';
import * as path from 'path';

/**
 * atomix 持久化根目录（应用层独立域，见 dev-plan §2）。
 * 可通过环境变量 ATOMIX_ROOT 覆盖，默认 ~/.atomix。
 *
 * 该目录同时作为 sema-core 的 ATOMIX_ROOT（见 bootstrap.ts），从而使
 * model.conf / history / projects.conf / 用户级 skills|agents|commands / mcp.json
 * 全部落入 atomix 独立域，与 semaclaw、sema-code 互不干扰。
 */
export function getAtomixRoot(): string {
  const custom = process.env.ATOMIX_ROOT;
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), '.atomix');
}
