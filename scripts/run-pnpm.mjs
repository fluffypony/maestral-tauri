import { spawnSync } from "node:child_process";

export function runPnpm(args, options = {}) {
  const env = options.env ?? process.env;
  const npmExecPath = env.npm_execpath?.trim();
  const hasNodeCli = npmExecPath && /\.(?:cjs|mjs|js)$/i.test(npmExecPath);
  const command = hasNodeCli ? process.execPath : process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const commandArgs = hasNodeCli ? [npmExecPath, ...args] : args;

  return spawnSync(command, commandArgs, {
    ...options,
    env,
    shell: !hasNodeCli && process.platform === "win32",
  });
}
