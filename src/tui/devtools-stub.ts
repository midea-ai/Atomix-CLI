/**
 * react-devtools-core 的空 stub。
 * ink 的 reconciler 在 DEV=true 时动态 import react-devtools-core；esbuild ESM 打包会把
 * external import 提升为 eager 加载导致运行时解析失败，故用 alias 指到此 stub 消解。
 */
export default { connectToDevTools: () => {} };
