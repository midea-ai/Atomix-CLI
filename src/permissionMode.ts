/**
 * 权限模式（core `permissionMode`）的前端元数据：显示名 / 说明 / 循环顺序 / 参数解析。
 * TUI（Shift+Tab 循环、输入框下状态行、/permissions）与 REPL（/permissions、Shift+Tab）共用。
 *
 * - step-by-step（默认）：现行逐项确认
 * - action-check：只读操作（只读工具、只读 Bash 命令、readOnlyHint MCP、Skill 加载）免确认，其余照旧
 * - free-style：全部免确认（工具自身的安全校验与 hooks 仍生效）
 */
import type { PermissionMode } from 'atomix-core';
import { PERMISSION_MODES, DEFAULT_PERMISSION_MODE } from 'atomix-core';
import { padDisplay } from './textWidth';
import { t, type CliMessageKey } from './i18n';
import type { Translator } from 'atomix-core';

export { DEFAULT_PERMISSION_MODE };
export type { PermissionMode };

export interface PermissionModeMeta {
  /** 英文短名（状态行 / /status 用） */
  label: string;
  /** 一句话中文说明 */
  hint: string;
  /** 主题色键：step 中性、action-check 强调、free-style 警示 */
  tone: 'muted' | 'accent' | 'warning';
}

const META: Record<PermissionMode, Omit<PermissionModeMeta, 'hint'> & { hintKey: CliMessageKey }> = {
  'step-by-step': { label: 'step by step', hintKey: 'cli.perm.hint.stepByStep', tone: 'muted' },
  'action-check': { label: 'action check', hintKey: 'cli.perm.hint.actionCheck', tone: 'accent' },
  'free-style': { label: 'free style', hintKey: 'cli.perm.hint.freeStyle', tone: 'warning' },
};

/** 循环顺序即 core 导出的 PERMISSION_MODES：step-by-step → action-check → free-style → … */
export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = PERMISSION_MODES;

/** 静态表只存 hintKey,展示时按语言渲染(缺省进程默认;交互入口进程语言 = 会话语言) */
export function permissionModeMeta(mode: PermissionMode, tr: Translator<CliMessageKey> = t): PermissionModeMeta {
  const m = META[mode] ?? META[DEFAULT_PERMISSION_MODE];
  return { label: m.label, hint: tr(m.hintKey), tone: m.tone };
}

/** Shift+Tab：取下一个模式（未知值从头开始） */
export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  const i = PERMISSION_MODE_ORDER.indexOf(mode);
  return PERMISSION_MODE_ORDER[(i + 1) % PERMISSION_MODE_ORDER.length];
}

/**
 * 解析 /permissions 参数：接受模式全名、去连字符/空格的写法与唯一前缀
 * （free / action / step / ac / fs …）。无法解析返回 null。
 */
export function parsePermissionMode(arg: string | undefined): PermissionMode | null {
  if (!arg) return null;
  const norm = arg.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!norm) return null;
  const hits = PERMISSION_MODE_ORDER.filter((m) => {
    const key = m.replace(/-/g, '');
    return key === norm || key.startsWith(norm);
  });
  if (hits.length === 1) return hits[0];
  // 首字母缩写：sbs / ac / fs
  const abbr = PERMISSION_MODE_ORDER.find((m) => m.split('-').map((w) => w[0]).join('') === norm);
  return abbr ?? null;
}

/** /permissions 无参时的说明文本 */
export function describePermissionModes(current: PermissionMode): string {
  return [
    t('cli.perm.current', { label: permissionModeMeta(current).label, mode: current }),
    ...PERMISSION_MODE_ORDER.map((m) => {
      const meta = permissionModeMeta(m);
      return `  ${m === current ? '●' : '○'} ${padDisplay(m, 13)} ${meta.hint}`;
    }),
    '  ' + t('cli.perm.switchHint'),
  ].join('\n');
}
