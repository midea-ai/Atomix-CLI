/**
 * `/extensions` 命令(docs/modality-extension-v1.md A9):list / status | restart <name> | stop <name> | grant|revoke <name> <cap> | rephrase [on|off|status]
 * `permit` 的 grant 在 TUI 弹确认卡(askSelect),其余能力直接写 grants。
 */
import type { CliMessageKey } from '../i18n';
import { tFor, type LocaleSource } from '../errText';
import { notice, type Notice } from '../notice';
import { usageLine } from '../slashCommands';
import { alignColumns } from '../textWidth';
import { CAPABILITIES, isCapability, type GrantsStore } from './grants';
import type { ExtensionHost } from './host';
import type { RephraseConfig } from './inputPipeline';

export interface ExtensionsCommandDeps {
  host: ExtensionHost | null;
  grants: GrantsStore;
  /** 会话语言来源(bridge.core) */
  locale: LocaleSource;
  /** 确认卡(permit 授权);缺省视为拒绝 */
  confirm?: (question: string) => Promise<boolean>;
  rephrase: { get(): RephraseConfig; setEnabled(on: boolean): void };
}

export async function extensionsCommand(args: string[], deps: ExtensionsCommandDeps): Promise<Notice> {
  const tr = tFor(deps.locale);
  const [sub, name, cap] = args;
  const usage = (): Notice => notice(usageLine('cli.usage.extensions', deps.locale), 'warn');
  switch (sub ?? 'list') {
    case 'list':
    case 'status':
      return notice(listText(deps));
    case 'restart': {
      if (!name) return usage();
      if (!deps.host?.has(name)) return notice(tr('cli.ext.unknown', { name }), 'warn');
      await deps.host.restart(name);
      return notice(tr('cli.ext.restarted', { name }), 'success');
    }
    case 'stop':
    case 'disable': {
      if (!name) return usage();
      if (!deps.host?.has(name)) return notice(tr('cli.ext.unknown', { name }), 'warn');
      await deps.host.stop(name, 'disabled');
      return notice(tr('cli.ext.stopped', { name }), 'success');
    }
    case 'grant':
    case 'revoke': {
      if (!name || !cap) return usage();
      if (!isCapability(cap)) return notice(tr('cli.ext.unknownCapability', { cap, available: CAPABILITIES.join(' / ') }), 'warn');
      const m = deps.host?.manifest(name);
      if (!m) return notice(tr('cli.ext.unknown', { name }), 'warn');
      if (!m.capabilities.includes(cap)) return notice(tr('cli.ext.notDeclared', { name, cap }), 'warn');
      if (sub === 'grant') {
        if (cap === 'permit') {
          const ok = deps.confirm ? await deps.confirm(tr('cli.ext.permitConfirm', { name })) : false;
          if (!ok) return notice(tr('cli.ext.grantCancelled', { name, cap }), 'warn');
        }
        return deps.grants.grant(m.extId, cap) ? notice(tr('cli.ext.granted', { name, cap }), 'success') : notice(tr('cli.ext.alreadyGranted', { name, cap }));
      }
      return deps.grants.revoke(m.extId, cap) ? notice(tr('cli.ext.revoked', { name, cap }), 'success') : notice(tr('cli.ext.notGranted', { name, cap }));
    }
    case 'rephrase': {
      const mode = name;
      if (!mode || mode === 'status') {
        const c = deps.rephrase.get();
        return notice(tr('cli.ext.rephraseStatus', { state: c.enabled ? 'on' : 'off', applyTo: c.applyTo, minChars: c.minChars, timeoutMs: c.timeoutMs }));
      }
      if (mode !== 'on' && mode !== 'off') return usage();
      deps.rephrase.setEnabled(mode === 'on');
      return notice(tr('cli.ext.rephraseSet', { state: mode }), 'success');
    }
    default:
      return usage();
  }
}

function listText(deps: ExtensionsCommandDeps): string {
  const tr = tFor(deps.locale);
  const infos = deps.host?.info() ?? [];
  if (!infos.length) return tr('cli.ext.none', { usage: usageLine('cli.usage.extensions', deps.locale) });
  const rows: Array<readonly [string, string]> = infos.map((i) => {
    const mark = i.state === 'running' ? '●' : i.state === 'starting' ? '◌' : i.state === 'failed' ? '✗' : '○';
    const caps = i.declared.map((c) => (i.granted.includes(c) ? c : `${c}?`)).join(',');
    const right = [tr(`cli.ext.state.${i.state}` as CliMessageKey), caps || '-', i.version ? `v${i.version}` : '', i.commands.join(' '), i.status ?? '', i.lastError ? `⚠ ${i.lastError}` : '']
      .filter(Boolean)
      .join('  ');
    return [`${mark} ${i.name}`, right] as const;
  });
  return [...alignColumns(rows), tr('cli.ext.listHint')].join('\n  ');
}
