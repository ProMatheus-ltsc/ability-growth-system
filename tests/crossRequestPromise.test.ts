import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { getDummyPasswordHash, verifyPassword } from '@shared/core/server/authCore';

/**
 * 跨请求 Promise（Workers `handle_cross_request_promise_resolution`）。
 *
 * 线上报错：
 *   "This promise was created by a request that has since ended, so it can never settle.
 *    With the handle_cross_request_promise_resolution compatibility flag, a promise can only
 *    settle in the request that created it, and settling it after that request ends is dropped."
 *
 * 成因：把 Promise 存进模块作用域当缓存，第二个请求 await 到的是**上一个请求的** Promise。
 * 数据（字符串 / 布尔 / 数字）可以跨请求共享，Promise 不行 —— 它的 I/O 绑在创建它的请求上，
 * 那个请求结束后要么 settle 被丢弃，要么永远等不到，表现为「请求一直挂着」。
 *
 * 本文件锁两件事：
 * 1. 运行时：哑元哈希缓存的是字符串，多次调用拿到同一个值；
 * 2. 静态：functions/ 与 shared-core/src/server/ 的**模块作用域**不出现 Promise 类型的缓存。
 *    这条是防回归的护栏 —— 这类 bug 在本地单请求测试里跑不出来，只有上云才炸。
 */

const PROJECT_ROOT = path.resolve(import.meta.dirname, '..');
const SHARED_SERVER = path.resolve(PROJECT_ROOT, '../shared-core/src/server');

/** 递归收集 .ts 文件（跳过 node_modules / dist） */
function collectTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) collectTs(full, out);
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** 模块作用域（缩进为 0）的 `let/const` 声明里出现 Promise 类型 → 可疑的跨请求缓存 */
function findModuleScopePromiseCaches(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  const hits: string[] = [];
  source.split(/\r?\n/).forEach((line, index) => {
    const declaration = /^(?:let|const|var)\s+[A-Za-z_$][\w$]*\s*:\s*(.+)$/.exec(line);
    if (!declaration) return;
    const type = declaration[1];
    // 只关心「缓存一个 Promise」这一种：Promise<...> 作为声明类型（含 Map<K, Promise<...>>）
    if (!/\bPromise\s*</.test(type)) return;
    hits.push(`${path.relative(PROJECT_ROOT, file)}:${index + 1}  ${line.trim()}`);
  });
  return hits;
}

describe('跨请求 Promise 护栏', () => {
  it('functions/ 模块作用域不缓存 Promise', () => {
    const hits = collectTs(path.join(PROJECT_ROOT, 'functions')).flatMap(findModuleScopePromiseCaches);
    expect(hits, `这些模块级 Promise 缓存会跨请求复用，必须改成缓存结果值：\n${hits.join('\n')}`).toEqual([]);
  });

  it('shared-core/src/server/ 模块作用域不缓存 Promise', () => {
    // 公共包不在本仓库里（file:../shared-core），没有同层 checkout 时跳过，别把缺依赖报成缺陷
    if (!existsSync(SHARED_SERVER)) {
      expect(existsSync(SHARED_SERVER)).toBe(false);
      return;
    }
    const hits = collectTs(SHARED_SERVER).flatMap(findModuleScopePromiseCaches);
    expect(hits, `这些模块级 Promise 缓存会跨请求复用，必须改成缓存结果值：\n${hits.join('\n')}`).toEqual([]);
  });

  it('哑元哈希缓存的是字符串：后续调用拿到同一个已算好的值', async () => {
    const first = await getDummyPasswordHash();
    expect(typeof first).toBe('string');
    expect(first.length).toBeGreaterThan(0);
    // 第二次、第三次调用应当直接拿到缓存值 —— 旧实现返回的是**上一个请求创建的 Promise**
    expect(await getDummyPasswordHash()).toBe(first);
    expect(await getDummyPasswordHash()).toBe(first);
    // 缓存值必须是能用来跑 PBKDF2 比对的合法哈希（哑元哈希的唯一用途）
    expect(await verifyPassword('dummy-password-not-used', first)).toBe(true);
  });

  it('并发调用都能拿到可用的哈希（冷启动允许各算一次，但不会串到别人的 Promise）', async () => {
    const [a, b] = await Promise.all([getDummyPasswordHash(), getDummyPasswordHash()]);
    expect(await verifyPassword('dummy-password-not-used', a)).toBe(true);
    expect(await verifyPassword('dummy-password-not-used', b)).toBe(true);
  });
});
