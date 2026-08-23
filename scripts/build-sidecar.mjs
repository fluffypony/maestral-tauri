import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageSidecar } from "./stage-sidecar.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pyinstallerVersion = "6.22.2";

function hostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host: (.+)$/m.exec(output);
  if (!match) throw new Error("Could not read the Rust host target");
  return match[1];
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    env: options.env ?? process.env,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: options.capture ? "utf8" : undefined,
    timeout: options.timeout,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = options.capture ? `\n${result.stderr || result.stdout || ""}` : "";
    throw new Error(`${command} exited with status ${result.status}${output}`);
  }
  return result.stdout?.trim() ?? "";
}

function venvExecutable(venv, name) {
  return process.platform === "win32"
    ? resolve(venv, "Scripts", `${name}.exe`)
    : resolve(venv, "bin", name);
}

function assertHostCanBuild(target) {
  const targetIsMac = target.endsWith("apple-darwin");
  const targetIsLinux = target.includes("-linux-");
  const targetIsWindows = target.includes("-windows-");
  if (!targetIsMac && !targetIsLinux && !targetIsWindows) {
    throw new Error("The PyInstaller sidecar build supports macOS, Linux, and Windows targets");
  }
  if (targetIsMac && process.platform !== "darwin") {
    throw new Error(`Build ${target} on macOS because PyInstaller does not cross-compile`);
  }
  if (targetIsLinux && process.platform !== "linux") {
    throw new Error(`Build ${target} on Linux because PyInstaller does not cross-compile`);
  }
  if (targetIsWindows && process.platform !== "win32") {
    throw new Error(`Build ${target} on Windows because PyInstaller does not cross-compile`);
  }
}

export function targetArchitecture(target) {
  return target.startsWith("aarch64-")
    ? "arm64"
    : target.startsWith("x86_64-")
      ? "x64"
      : target.startsWith("i686-")
        ? "x86"
        : null;
}

export function pythonPlatformArchitecture(platformTag, pointerBits) {
  const tag = platformTag.toLowerCase().replaceAll("_", "-");
  if (/(^|-)aarch64($|-)|(^|-)arm64($|-)/.test(tag)) return "arm64";
  if (/(^|-)x86-64($|-)|(^|-)amd64($|-)/.test(tag)) return "x64";
  if (tag === "win32" || /(^|-)(i[3-6]86|x86)($|-)/.test(tag)) return "x86";
  if (pointerBits === 64 && tag.includes("64")) return "x64";
  if (pointerBits === 32) return "x86";
  return null;
}

function assertPythonCanBuild(target, python) {
  if (process.platform === "darwin") return;

  const expectedArchitecture = targetArchitecture(target);
  if (!expectedArchitecture) return;

  const report = run(
    python,
    [
      "-c",
      "import json, struct, sysconfig; print(json.dumps({'platform': sysconfig.get_platform(), 'bits': struct.calcsize('P') * 8}))",
    ],
    { capture: true },
  );
  let details;
  try {
    details = JSON.parse(report);
  } catch {
    throw new Error(`Python returned an invalid platform report: ${report}`);
  }
  const pythonArchitecture = pythonPlatformArchitecture(details.platform, details.bits);
  if (pythonArchitecture !== expectedArchitecture) {
    throw new Error(
      `Python uses ${details.platform}, but ${target} needs ${expectedArchitecture} Python. ` +
        "Set MAESTRAL_PYTHON or MAESTRAL_TARGET_TRIPLE to a matching architecture.",
    );
  }
}

function architectureArgs(target) {
  if (target === "universal-apple-darwin") return ["--target-architecture", "universal2"];
  if (target.startsWith("aarch64-apple-")) return ["--target-architecture", "arm64"];
  if (target.startsWith("x86_64-apple-")) return ["--target-architecture", "x86_64"];
  return [];
}

export function pyinstallerSigningArgs(target, signingIdentity) {
  if (!target.endsWith("-apple-darwin") || !signingIdentity?.trim()) return [];
  return ["--codesign-identity", signingIdentity.trim()];
}

export function buildSidecar(options = {}) {
  const target = options.target ?? process.env.MAESTRAL_TARGET_TRIPLE ?? hostTriple();
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) throw new Error(`Invalid Rust target: ${target}`);
  assertHostCanBuild(target);

  const source = resolve(projectRoot, options.source ?? process.env.MAESTRAL_SOURCE ?? "../maestral-ng");
  const sourceConfig = resolve(source, "pyproject.toml");
  if (!existsSync(sourceConfig)) {
    throw new Error(`Maestral source is missing: ${sourceConfig}. Set MAESTRAL_SOURCE.`);
  }

  const buildRoot = resolve(projectRoot, "src-tauri", "target", "sidecar", target);
  const venv = resolve(buildRoot, "venv");
  const python = options.python ?? process.env.MAESTRAL_PYTHON ?? "python3";
  const signingIdentity =
    options.signingIdentity ?? process.env.APPLE_SIGNING_IDENTITY?.trim();
  assertPythonCanBuild(target, python);
  const venvPython = venvExecutable(venv, "python");
  const pyinstaller = venvExecutable(venv, "pyinstaller");
  mkdirSync(buildRoot, { recursive: true });

  if (!existsSync(venvPython)) run(python, ["-m", "venv", venv]);
  run(venvPython, [
    "-m",
    "pip",
    "install",
    "--disable-pip-version-check",
    "--upgrade",
    "--force-reinstall",
    `pyinstaller==${pyinstallerVersion}`,
    source,
  ]);

  const dist = resolve(buildRoot, "dist");
  const work = resolve(buildRoot, "work");
  const spec = resolve(buildRoot, "spec");
  run(pyinstaller, [
    "--clean",
    "--noconfirm",
    "--onefile",
    "--noupx",
    "--name",
    "maestral-ng",
    "--distpath",
    dist,
    "--workpath",
    work,
    "--specpath",
    spec,
    "--copy-metadata",
    "maestral",
    "--collect-data",
    "maestral",
    "--collect-all",
    "keyring",
    "--collect-all",
    "keyrings.alt",
    "--collect-submodules",
    "watchdog.observers",
    ...architectureArgs(target),
    ...pyinstallerSigningArgs(target, signingIdentity),
    resolve(projectRoot, "scripts", "maestral-sidecar.py"),
  ]);

  const suffix = target.includes("windows") ? ".exe" : "";
  const executable = resolve(dist, `maestral-ng${suffix}`);
  if (!existsSync(executable)) throw new Error(`PyInstaller did not create ${executable}`);
  const version = run(executable, ["--version"], { capture: true, timeout: 30_000 });
  process.stdout.write(`Built Maestral ${version} for ${target}\n`);
  return { executable, target, version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const sidecar = buildSidecar();
  await stageSidecar(sidecar.executable, sidecar.target);
}
