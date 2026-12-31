/**
 * Loaded before test modules by `tsx --import ./test/setup.ts --test`.
 * Each test process gets private storage, even when the caller exports real roots.
 * Individual fixtures may override these variables and restore this safe default.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const testStorageRoot = mkdtempSync(join(tmpdir(), 'atomix-test-storage-'));
process.env.ATOMIX_ROOT = join(testStorageRoot, 'atomix');
process.env.ATOMIX_LLM_LOG_ROOT = join(testStorageRoot, 'llm');
process.env.ATOMIX_LANG = process.env.ATOMIX_LANG ?? 'zh-CN';

// Capture our directory, not process.env: fixtures can change the environment.
process.once('exit', () => rmSync(testStorageRoot, { recursive: true, force: true }));
