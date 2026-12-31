/**
 * 版本号单一真源：来自 package.json。esbuild 打包时内联（dist 里不再依赖运行时
 * 文件定位），tsx/tsc 走 resolveJsonModule。
 */
import pkg from '../package.json';

export const VERSION: string = pkg.version;
