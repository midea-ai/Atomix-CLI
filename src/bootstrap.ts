/**
 * 进程级隔离引导 —— 必须在任何 sema-core 模块加载前 import（cli.ts 首行）。
 *
 * sema-core 的所有持久化路径都懒读取 ATOMIX_ROOT（savePath.ts getAtomixRootDir），
 * 把它指到 atomix 根目录即可整体隔离：模型配置、会话历史、项目权限白名单、
 * 用户级 skills/agents/commands、全局 mcp.json。
 * LLM 调用日志默认落 ~/.semaclaw（getLLMLogsDir），用 ATOMIX_LLM_LOG_ROOT 一并收进来。
 */
import * as fs from 'fs';
import { getAtomixRoot } from './paths';

const root = getAtomixRoot();
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
process.env.ATOMIX_ROOT = root;
if (!process.env.ATOMIX_LLM_LOG_ROOT) {
  process.env.ATOMIX_LLM_LOG_ROOT = root;
}
