/**
 * 扩展能力授权的持久化(docs/modality-extension-v1.md A7):~/.atomix/extension-grants.json,用户级、不做项目 override。
 * 生效能力 = declared ∩ granted;新增能力(declared 与记录里的 declaredAt 不同)默认未授权。
 */
import { readProtectedStorageFile, writeStorageFile } from '../storageFiles';
import * as path from 'path';
import { getAtomixRoot } from '../paths';

export const CAPABILITIES = ['input', 'draft', 'interrupt', 'quick', 'status', 'permit'] as const;
export type Capability = (typeof CAPABILITIES)[number];

export function isCapability(x: unknown): x is Capability {
  return typeof x === 'string' && (CAPABILITIES as readonly string[]).includes(x);
}

export interface GrantRecord {
  granted: Capability[];
  declaredAt: Capability[];
  updatedAt: string;
}

export type GrantsFile = Record<string, GrantRecord>;

export function grantsFilePath(): string {
  return path.join(getAtomixRoot(), 'extension-grants.json');
}

function readFile(): GrantsFile {
  try {
    const parsed = JSON.parse(readProtectedStorageFile(grantsFilePath())) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: GrantsFile = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const r = v as Partial<GrantRecord>;
      out[k] = {
        granted: Array.isArray(r.granted) ? r.granted.filter(isCapability) : [],
        declaredAt: Array.isArray(r.declaredAt) ? r.declaredAt.filter(isCapability) : [],
        updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeFile(data: GrantsFile): void {
  writeStorageFile(grantsFilePath(), JSON.stringify(data, null, 2) + '\n');
}

/** 内存态 + 落盘;每个副作用执行前用 effective() 重读(不用请求到达时的快照) */
export class GrantsStore {
  private data: GrantsFile;
  onChange: ((extId: string, granted: Capability[]) => void) | null = null;

  constructor(initial?: GrantsFile) {
    this.data = initial ?? readFile();
  }

  reload(): void {
    this.data = readFile();
  }

  record(extId: string): GrantRecord | undefined {
    return this.data[extId];
  }

  /**
   * 装载时对齐声明:首次装载(无记录)全部未授权;记录里的 declaredAt 与本次 declared 不同 → 新增项未授权、
   * 移除项从 granted 剔除。返回新增(未授权)的能力,供 notice 一次。
   */
  reconcile(extId: string, declared: Capability[]): Capability[] {
    const cur = this.data[extId];
    const prevDeclared = new Set(cur?.declaredAt ?? []);
    const added = declared.filter((c) => !prevDeclared.has(c));
    const granted = (cur?.granted ?? []).filter((c) => declared.includes(c));
    const changed = !cur || added.length > 0 || cur.declaredAt.length !== declared.length || granted.length !== cur.granted.length;
    if (changed) {
      this.data[extId] = { granted, declaredAt: [...declared], updatedAt: new Date().toISOString() };
      writeFile(this.data);
    }
    return added;
  }

  /** 生效能力:declared ∩ granted */
  effective(extId: string, declared: readonly Capability[]): Capability[] {
    const granted = new Set(this.data[extId]?.granted ?? []);
    return declared.filter((c) => granted.has(c));
  }

  grant(extId: string, cap: Capability): boolean {
    const cur = this.data[extId] ?? { granted: [], declaredAt: [], updatedAt: '' };
    if (cur.granted.includes(cap)) return false;
    this.data[extId] = { ...cur, granted: [...cur.granted, cap], updatedAt: new Date().toISOString() };
    writeFile(this.data);
    this.onChange?.(extId, this.data[extId].granted);
    return true;
  }

  revoke(extId: string, cap: Capability): boolean {
    const cur = this.data[extId];
    if (!cur || !cur.granted.includes(cap)) return false;
    this.data[extId] = { ...cur, granted: cur.granted.filter((c) => c !== cap), updatedAt: new Date().toISOString() };
    writeFile(this.data);
    this.onChange?.(extId, this.data[extId].granted);
    return true;
  }
}
