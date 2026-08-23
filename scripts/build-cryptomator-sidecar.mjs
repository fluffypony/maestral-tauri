import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcherName = "maestral-cryptomator-sidecar";
const shadedJar = `${launcherName}-all.jar`;
const runtimeModules =
  "java.base,java.compiler,java.desktop,java.naming,java.sql,jdk.unsupported";

function hostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = /^host: (.+)$/m.exec(output);
  if (!match) throw new Error("Could not read the Rust host target");
  return match[1];
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? projectRoot,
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
  return (result.stdout || result.stderr)?.trim() ?? "";
}

function executable(home, name) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return resolve(home, "bin", `${name}${suffix}`);
}

export function launcherRelativePath(platform = process.platform) {
  if (platform === "darwin") {
    return join(
      "cryptomator",
      `${launcherName}.app`,
      "Contents",
      "MacOS",
      launcherName,
    );
  }
  if (platform === "linux") {
    return join("cryptomator", launcherName, "bin", launcherName);
  }
  if (platform === "win32") {
    return join("cryptomator", launcherName, `${launcherName}.exe`);
  }
  throw new Error(`Cryptomator packaging does not support ${platform}`);
}

export function cryptomatorBundleEnvironment(
  resourceDirectory,
  { platform = process.platform, environment = process.env } = {},
) {
  if (platform !== "linux") return {};

  const serverLibraryDirectory = resolve(
    resourceDirectory,
    "cryptomator",
    launcherName,
    "lib",
    "runtime",
    "lib",
    "server",
  );
  const existingLibraryPath = environment.LD_LIBRARY_PATH?.trim();
  return {
    LD_LIBRARY_PATH: [serverLibraryDirectory, existingLibraryPath]
      .filter(Boolean)
      .join(delimiter),
  };
}

export function javaMajor(versionOutput) {
  const match = /version "(?:(\d+)\.)?(\d+)/.exec(versionOutput);
  if (!match) throw new Error(`Could not read the JDK version: ${versionOutput}`);
  return Number(match[1] || match[2]);
}

export function javaArchitecture(settingsOutput) {
  const match = /^\s*os\.arch\s*=\s*(\S+)\s*$/m.exec(settingsOutput);
  if (!match) throw new Error("Could not read the JDK architecture");
  const value = match[1].toLowerCase();
  if (["aarch64", "arm64"].includes(value)) return "arm64";
  if (["amd64", "x86_64"].includes(value)) return "x64";
  if (["x86", "i386", "i686"].includes(value)) return "x86";
  throw new Error(`The JDK architecture is not supported: ${match[1]}`);
}

function targetArchitecture(target) {
  if (target.startsWith("aarch64-")) return "arm64";
  if (target.startsWith("x86_64-")) return "x64";
  if (target.startsWith("i686-")) return "x86";
  throw new Error(`The target architecture is not supported: ${target}`);
}

function assertNativeTarget(target) {
  const expectedPlatform = target.endsWith("apple-darwin")
    ? "darwin"
    : target.includes("linux")
      ? "linux"
      : target.includes("windows")
        ? "win32"
        : null;
  if (!expectedPlatform) throw new Error(`Unsupported Cryptomator target: ${target}`);
  if (expectedPlatform !== process.platform) {
    throw new Error(`Build the Cryptomator runtime for ${target} on ${expectedPlatform}`);
  }
  if (target.startsWith("universal-")) {
    throw new Error("Build separate native Cryptomator runtimes for each macOS architecture");
  }
}

function findJavaHome(environment) {
  const configured =
    environment.MAESTRAL_JAVA_HOME?.trim() || environment.JAVA_HOME?.trim();
  if (configured) return resolve(configured);
  if (process.platform === "darwin" && existsSync("/opt/homebrew/opt/openjdk")) {
    return "/opt/homebrew/opt/openjdk";
  }
  const java = process.platform === "win32" ? "java.exe" : "java";
  const found = run(
    process.platform === "win32" ? "where.exe" : "sh",
    process.platform === "win32" ? [java] : ["-c", "command -v java"],
    { capture: true },
  )
    .split(/\r?\n/, 1)[0]
    .trim();
  return resolve(dirname(realpathSync(found)), "..");
}

function signMacImage(appImage, identity) {
  if (!identity) return;
  run("codesign", [
    "--force",
    "--options",
    "runtime",
    "--sign",
    identity,
    "--timestamp",
    "--deep",
    appImage,
  ]);
  run("codesign", ["--verify", "--deep", "--strict", appImage]);
}

function signWindowsImage(appImage, environment) {
  const thumbprint = environment.MAESTRAL_WINDOWS_CERTIFICATE_THUMBPRINT?.trim();
  if (!thumbprint) return;
  const timestampUrl = environment.MAESTRAL_WINDOWS_TIMESTAMP_URL?.trim();
  const files = [];
  const queue = [appImage];
  while (queue.length > 0) {
    const directory = queue.pop();
    for (const entry of readFileEntries(directory)) {
      if (entry.directory) queue.push(entry.path);
      else if (/\.(?:dll|exe)$/i.test(entry.path)) files.push(entry.path);
    }
  }
  for (const file of files) {
    const args = ["sign", "/sha1", thumbprint, "/fd", "sha256"];
    if (timestampUrl) args.push("/tr", timestampUrl, "/td", "sha256");
    args.push(file);
    run("signtool.exe", args);
  }
}

function readFileEntries(directory) {
  return readdirSync(directory, { withFileTypes: true }).map((entry) => ({
    path: resolve(directory, entry.name),
    directory: entry.isDirectory(),
  }));
}

function materializeSymlinks(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink()) {
      const target = realpathSync(path);
      const targetMetadata = statSync(target);
      rmSync(path, { force: true, recursive: targetMetadata.isDirectory() });
      if (targetMetadata.isDirectory()) {
        cpSync(target, path, { dereference: true, recursive: true });
        materializeSymlinks(path);
      } else {
        copyFileSync(target, path);
      }
    } else if (metadata.isDirectory()) {
      materializeSymlinks(path);
    }
  }
}

function makePackageTreeWritable(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    const metadata = lstatSync(path);
    if (metadata.isDirectory()) {
      chmodSync(path, metadata.mode | 0o700);
      makePackageTreeWritable(path);
    } else {
      chmodSync(path, metadata.mode | 0o600);
    }
  }
}

export function buildCryptomatorSidecar(options = {}) {
  const environment = options.environment ?? process.env;
  const target = options.target ?? environment.MAESTRAL_TARGET_TRIPLE ?? hostTriple();
  if (!/^[A-Za-z0-9_.-]+$/.test(target)) throw new Error(`Invalid Rust target: ${target}`);
  assertNativeTarget(target);

  const source = resolve(
    projectRoot,
    options.source ?? environment.MAESTRAL_SOURCE ?? "../maestral-ng",
  );
  const project = resolve(source, "sidecars", "cryptomator");
  const wrapper = resolve(project, process.platform === "win32" ? "mvnw.cmd" : "mvnw");
  if (!existsSync(wrapper)) {
    throw new Error(`The Cryptomator sidecar source is missing: ${project}`);
  }

  const javaHome = findJavaHome(environment);
  const java = executable(javaHome, "java");
  const jpackage = executable(javaHome, "jpackage");
  if (!existsSync(java) || !existsSync(jpackage)) {
    throw new Error(`JDK tools are missing from ${javaHome}`);
  }
  const version = run(java, ["-XshowSettings:properties", "-version"], {
    capture: true,
  });
  if (javaMajor(version) < 25) throw new Error("The Cryptomator build needs JDK 25 or later");
  const jdkArchitecture = javaArchitecture(version);
  if (jdkArchitecture !== targetArchitecture(target)) {
    throw new Error(
      `The JDK uses ${jdkArchitecture}, but ${target} needs ${targetArchitecture(target)}`,
    );
  }

  const buildEnvironment = { ...environment, JAVA_HOME: javaHome };
  if (process.platform !== "win32") chmodSync(wrapper, 0o755);
  run(wrapper, ["--batch-mode", "verify"], { cwd: project, env: buildEnvironment });

  const jar = resolve(project, "target", shadedJar);
  if (!existsSync(jar)) throw new Error(`Maven did not create ${jar}`);
  const temporary = mkdtempSync(join(tmpdir(), "maestral-cryptomator-package-"));
  const input = resolve(temporary, "input");
  const output = resolve(temporary, "output");
  mkdirSync(input, { recursive: true });
  mkdirSync(output, { recursive: true });
  copyFileSync(jar, resolve(input, shadedJar));

  try {
    run(
      jpackage,
      [
        "--type",
        "app-image",
        "--name",
        launcherName,
        "--input",
        input,
        "--main-jar",
        shadedJar,
        "--main-class",
        "org.getmaestral.cryptomator.Main",
        "--dest",
        output,
        "--add-modules",
        runtimeModules,
        "--java-options",
        "-Djava.awt.headless=true",
      ],
      { env: buildEnvironment },
    );

    const appImage = resolve(
      output,
      process.platform === "darwin" ? `${launcherName}.app` : launcherName,
    );
    if (!existsSync(appImage)) throw new Error(`jpackage did not create ${appImage}`);
    materializeSymlinks(appImage);
    makePackageTreeWritable(appImage);
    if (process.platform === "darwin") {
      signMacImage(appImage, options.signingIdentity);
    } else if (process.platform === "win32" && options.sign) {
      signWindowsImage(appImage, environment);
    }

    const stageRoot = resolve(
      projectRoot,
      "src-tauri",
      "target",
      "cryptomator",
      target,
      "resources",
    );
    rmSync(stageRoot, { recursive: true, force: true });
    const cryptomatorRoot = resolve(stageRoot, "cryptomator");
    mkdirSync(cryptomatorRoot, { recursive: true });
    cpSync(appImage, resolve(cryptomatorRoot, basename(appImage)), {
      dereference: true,
      recursive: true,
      preserveTimestamps: true,
    });
    copyFileSync(resolve(project, "LICENSE.txt"), resolve(cryptomatorRoot, "LICENSE.txt"));
    copyFileSync(
      resolve(project, "THIRD_PARTY_NOTICES.md"),
      resolve(cryptomatorRoot, "THIRD_PARTY_NOTICES.md"),
    );

    const launcher = launcherRelativePath();
    if (!existsSync(resolve(stageRoot, launcher))) {
      throw new Error(`The staged Cryptomator launcher is missing: ${launcher}`);
    }
    const bundleEnvironment = cryptomatorBundleEnvironment(stageRoot, {
      environment: buildEnvironment,
    });
    if (
      process.platform === "linux" &&
      !existsSync(resolve(bundleEnvironment.LD_LIBRARY_PATH.split(delimiter, 1)[0], "libjvm.so"))
    ) {
      throw new Error("The staged Cryptomator JVM library is missing.");
    }
    return {
      target,
      resourceDirectory: stageRoot,
      launcher,
      bundleEnvironment,
      config: { bundle: { resources: { [`${stageRoot}/`]: "" } } },
    };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildCryptomatorSidecar();
}
