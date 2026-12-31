/**
 * 扩展清单收集与校验(docs/modality-extension-v1.md A2):
 * - marketplace 启用插件 plugin.json 的 `extensions` 数组(与 .mcp.json stdio server 同一套 command/args/env,${ATOMIX_PLUGIN_ROOT} 可用)
 * - 本地扩展 ~/.atomix/extensions/<name>/extension.json(只放全局,项目目录不放定义)
 * extId = <sourceId>/<pluginName>/<extName>,本地 local/-/<extName>;dataDir = ~/.atomix/extensions/<extName>/data/ 由宿主创建。
 */
import { readProtectedStorageFile, checkedDirectory } from '../storageFiles';
import * as fs from 'fs';
import * as path from 'path';
import { getAtomixRoot } from '../paths';
import { isCapability, type Capability } from './grants';
import type { CliMessageKey } from '../i18n';

export type ExtensionHostKind = 'tui';

export interface ExtensionManifest {
  name: string;
  extId: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  hosts: ExtensionHostKind[];
  capabilities: Capability[];
  /** 所属插件(本地扩展为 null) */
  pluginName: string | null;
  /** 清单所在目录(${ATOMIX_PLUGIN_ROOT}) */
  root: string;
  dataDir: string;
}

export interface ManifestWarning {
  code: CliMessageKey;
  params: Record<string, string | number>;
}

/** marketplace 提供的原始插件扩展声明 */
export interface PluginExtensionSource {
  pluginName: string;
  sourceId: string;
  pluginDir: string;
  extensions: unknown;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function extensionsRoot(): string {
  return path.join(getAtomixRoot(), 'extensions');
}

export function extensionDataDir(name: string): string {
  return path.join(extensionsRoot(), name, 'data');
}

function resolveRoot(s: string, root: string): string {
  return s.replace(/\$\{(CLAUDE|SEMACLAW|ATOMIX)_PLUGIN_ROOT\}/g, root);
}

/** 校验一条声明;失败返回原因(英文,供 warn 参数) */
export function parseExtensionEntry(raw: unknown, ctx: { root: string; pluginName: string | null; sourceId: string; defaultName?: string }): { manifest?: ExtensionManifest; error?: string; warnings: string[] } {
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'entry is not an object', warnings };
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' && o.name ? o.name : ctx.defaultName;
  if (!name || !NAME_RE.test(name)) return { error: `invalid extension name ${JSON.stringify(o.name ?? ctx.defaultName ?? '')}`, warnings };
  if (typeof o.command !== 'string' || !o.command.trim()) return { error: `extension ${name}: "command" is required`, warnings };
  const args = Array.isArray(o.args) ? o.args.map((a) => resolveRoot(String(a), ctx.root)) : [];
  const env: Record<string, string> = {};
  if (o.env && typeof o.env === 'object' && !Array.isArray(o.env)) {
    for (const [k, v] of Object.entries(o.env as Record<string, unknown>)) env[k] = resolveRoot(String(v), ctx.root);
  }
  const hostsRaw = Array.isArray(o.hosts) ? o.hosts : ['tui'];
  const hosts: ExtensionHostKind[] = [];
  for (const h of hostsRaw) {
    if (h === 'tui') hosts.push('tui');
    else warnings.push(`unsupported host ${JSON.stringify(h)} ignored`);
  }
  const caps: Capability[] = [];
  for (const c of Array.isArray(o.capabilities) ? o.capabilities : []) {
    if (isCapability(c)) {
      if (!caps.includes(c)) caps.push(c);
    } else warnings.push(`unknown capability ${JSON.stringify(c)} ignored`);
  }
  const extId = ctx.pluginName ? `${ctx.sourceId}/${ctx.pluginName}/${name}` : `local/-/${name}`;
  return {
    manifest: {
      name,
      extId,
      command: resolveRoot(o.command, ctx.root),
      args,
      env,
      hosts,
      capabilities: caps,
      pluginName: ctx.pluginName,
      root: ctx.root,
      dataDir: extensionDataDir(name),
    },
    warnings,
  };
}

function readJson(p: string, root: string): unknown {
  try {
    return JSON.parse(readProtectedStorageFile(p, root));
  } catch {
    return null;
  }
}

/**
 * 收集全部清单:插件声明先(按 marketplace 顺序)、本地扩展后;同名后加载者跳过并 ⚠;只保留 hosts 含 host 的;
 * 为每个保留的扩展创建 dataDir。
 */
export function collectExtensions(plugins: PluginExtensionSource[], host: ExtensionHostKind = 'tui', localRoot: string = extensionsRoot()): { manifests: ExtensionManifest[]; warnings: ManifestWarning[] } {
  const manifests: ExtensionManifest[] = [];
  const warnings: ManifestWarning[] = [];
  const seen = new Set<string>();

  const take = (r: ReturnType<typeof parseExtensionEntry>, where: string): void => {
    for (const w of r.warnings) warnings.push({ code: 'cli.ext.warnEntry', params: { where, reason: w } });
    if (r.error) {
      warnings.push({ code: 'cli.ext.warnEntry', params: { where, reason: r.error } });
      return;
    }
    const m = r.manifest!;
    if (seen.has(m.name)) {
      warnings.push({ code: 'cli.ext.warnDuplicate', params: { name: m.name, where } });
      return;
    }
    seen.add(m.name);
    if (!m.hosts.includes(host)) return;
    try {
      checkedDirectory(extensionsRoot());
      checkedDirectory(path.dirname(m.dataDir));
      fs.mkdirSync(checkedDirectory(m.dataDir), { recursive: true, mode: 0o700 });
    } catch (e) {
      warnings.push({ code: 'cli.ext.warnEntry', params: { where, reason: `cannot create dataDir: ${e instanceof Error ? e.message : String(e)}` } });
      return;
    }
    manifests.push(m);
  };

  for (const p of plugins) {
    if (p.extensions === undefined) continue;
    if (!Array.isArray(p.extensions)) {
      warnings.push({ code: 'cli.ext.warnEntry', params: { where: p.pluginName, reason: '"extensions" must be an array' } });
      continue;
    }
    for (const raw of p.extensions) take(parseExtensionEntry(raw, { root: p.pluginDir, pluginName: p.pluginName, sourceId: p.sourceId }), p.pluginName);
  }

  let localDirs: string[] = [];
  try {
    localDirs = fs.readdirSync(checkedDirectory(localRoot), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  } catch {
    // 无本地扩展目录
  }
  for (const dir of localDirs) {
    const file = path.join(localRoot, dir, 'extension.json');
    if (!fs.existsSync(file)) continue; // 只有 data/ 的目录(插件扩展的 dataDir)不是本地扩展
    const raw = readJson(file, localRoot);
    if (raw === null) {
      warnings.push({ code: 'cli.ext.warnEntry', params: { where: file, reason: 'invalid JSON' } });
      continue;
    }
    take(parseExtensionEntry(raw, { root: path.join(localRoot, dir), pluginName: null, sourceId: 'local', defaultName: dir }), file);
  }
  return { manifests, warnings };
}
