import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageName = "org.getmaestral.maestral.fileactions";

export function nativeWindowsArchitecture(
  environment = process.env,
  runtimeArchitecture = process.arch,
) {
  const reported =
    environment.PROCESSOR_ARCHITEW6432?.trim() ||
    environment.PROCESSOR_ARCHITECTURE?.trim() ||
    runtimeArchitecture;
  const architecture = reported.toLowerCase();
  if (["arm64", "aarch64"].includes(architecture)) return "arm64";
  if (["amd64", "x64", "x86_64"].includes(architecture)) return "x64";
  if (["x86", "ia32", "i686"].includes(architecture)) return "x86";
  throw new Error(`The Windows host architecture is not supported: ${reported}`);
}

export function appxVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (!match) throw new Error(`The app version cannot form an MSIX version: ${version}`);
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part > 65_535)) {
    throw new Error(`The app version exceeds an MSIX version field: ${version}`);
  }
  return `${parts.join(".")}.0`;
}

export function fileActionBundleConfig(
  files,
  {
    certificateThumbprint,
    timestampUrl,
    installerDirectory = resolve(projectRoot, "src-tauri", "windows"),
  } = {},
) {
  const resources = {
    [files.dll]: "MaestralExplorerCommand.dll",
    [files.helper]: "maestral-file-action.exe",
    [files.package]: "MaestralFileActions.msix",
    [files.managementScript]: "Manage-MaestralFileActions.ps1",
    [files.storeLogo]: "Assets/StoreLogo.png",
    [files.square44Logo]: "Assets/Square44x44Logo.png",
    [files.square150Logo]: "Assets/Square150x150Logo.png",
  };
  const windows = {
    nsis: {
      installMode: "currentUser",
      installerHooks: join(installerDirectory, "file-actions.nsh"),
    },
    wix: {
      fragmentPaths: [join(installerDirectory, "file-actions.wxs")],
      componentGroupRefs: ["MaestralFileActionsInstaller"],
    },
  };
  if (certificateThumbprint) windows.certificateThumbprint = certificateThumbprint;
  if (timestampUrl) {
    windows.timestampUrl = timestampUrl;
    windows.tsp = true;
  }
  return { bundle: { resources, windows } };
}

export function buildWindowsFileActions({
  target,
  release = false,
  environment = process.env,
  sourceDirectory = environment.MAESTRAL_FILE_ACTIONS_DIR?.trim()
    ? resolve(environment.MAESTRAL_FILE_ACTIONS_DIR)
    : resolve(projectRoot, "..", "maestral-file-actions"),
} = {}) {
  if (process.platform !== "win32") {
    throw new Error("The Explorer extension must build on Windows.");
  }
  if (!target?.includes("-windows-")) {
    throw new Error(`The Explorer extension needs a Windows target: ${target || "missing"}`);
  }

  const manifest = join(sourceDirectory, "windows", "package", "AppxManifest.xml.in");
  if (!existsSync(manifest)) {
    throw new Error(`The Explorer extension source is missing: ${manifest}`);
  }

  const certificateThumbprint = normaliseThumbprint(
    environment.MAESTRAL_WINDOWS_CERTIFICATE_THUMBPRINT,
  );
  const timestampUrl = environment.MAESTRAL_WINDOWS_TIMESTAMP_URL?.trim();
  if (release && !timestampUrl) {
    throw new Error("A Windows release needs MAESTRAL_WINDOWS_TIMESTAMP_URL.");
  }
  const certificateSubject = findCertificateSubject(certificateThumbprint, environment);
  const configuredPublisher = environment.MAESTRAL_WINDOWS_PACKAGE_PUBLISHER?.trim();
  if (
    configuredPublisher &&
    certificateSubject &&
    configuredPublisher.toLowerCase() !== certificateSubject.toLowerCase()
  ) {
    throw new Error(
      "MAESTRAL_WINDOWS_PACKAGE_PUBLISHER does not match the signing certificate subject.",
    );
  }
  const publisher = configuredPublisher || certificateSubject;
  if (!publisher) {
    throw new Error(
      "Set MAESTRAL_WINDOWS_PACKAGE_PUBLISHER because the certificate subject was not found.",
    );
  }

  const nativeArchitecture = nativeWindowsArchitecture(environment);
  const cmakePlatform = { arm64: "ARM64", x64: "x64", x86: "Win32" }[
    nativeArchitecture
  ];
  const tauriConfig = JSON.parse(
    readFileSync(resolve(projectRoot, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const packageVersion = appxVersion(tauriConfig.version);
  const buildRoot = resolve(
    projectRoot,
    "src-tauri",
    "target",
    "file-actions",
    `${target}-${nativeArchitecture}`,
  );
  const helperTarget = join(buildRoot, "helper-target");
  const helper = join(helperTarget, target, "release", "maestral-file-action.exe");
  const cmakeBuild = join(buildRoot, "cmake");

  mkdirSync(buildRoot, { recursive: true });
  runChecked(
    "cargo",
    [
      "build",
      "--locked",
      "--release",
      "--target",
      target,
      "--bin",
      "maestral-file-action",
      "--manifest-path",
      join(sourceDirectory, "Cargo.toml"),
    ],
    { environment: { ...environment, CARGO_TARGET_DIR: helperTarget } },
  );
  runChecked("cmake", [
    "-S",
    join(sourceDirectory, "windows"),
    "-B",
    cmakeBuild,
    "-A",
    cmakePlatform,
    `-DMAESTRAL_PACKAGE_ARCHITECTURE=${nativeArchitecture}`,
    `-DMAESTRAL_PACKAGE_PUBLISHER=${xmlAttribute(publisher)}`,
    `-DMAESTRAL_PACKAGE_VERSION=${packageVersion}`,
    `-DMAESTRAL_HELPER_PATH=${helper}`,
    `-DMAESTRAL_ASSET_DIR=${resolve(projectRoot, "src-tauri", "icons")}`,
  ]);
  runChecked("cmake", [
    "--build",
    cmakeBuild,
    "--config",
    "Release",
    "--target",
    "stage_sparse_package",
  ]);

  const sparseStage = join(cmakeBuild, "sparse-package");
  const identityStage = join(buildRoot, "identity-package");
  rmSync(identityStage, { recursive: true, force: true });
  mkdirSync(identityStage, { recursive: true });
  copyFileSync(join(sparseStage, "AppxManifest.xml"), join(identityStage, "AppxManifest.xml"));

  const packagePath = join(buildRoot, "MaestralFileActions.msix");
  const makeAppx = findWindowsSdkTool(
    "MakeAppx.exe",
    environment.MAESTRAL_MAKEAPPX,
    environment,
  );
  runChecked(makeAppx, [
    "pack",
    "/o",
    "/d",
    identityStage,
    "/nv",
    "/p",
    packagePath,
  ]);

  const signTool = findWindowsSdkTool(
    "SignTool.exe",
    environment.MAESTRAL_SIGNTOOL,
    environment,
  );
  const signArguments = [
    "sign",
    "/fd",
    "SHA256",
    "/sha1",
    certificateThumbprint,
    "/d",
    "Maestral file actions",
  ];
  if (timestampUrl) signArguments.push("/tr", timestampUrl, "/td", "SHA256");
  signArguments.push(packagePath);
  runChecked(signTool, signArguments);
  verifySignedPackage(signTool, packagePath, certificateThumbprint, {
    allowUntrustedRoot: !release,
    environment,
  });

  const files = {
    dll: requiredFile(join(sparseStage, "MaestralExplorerCommand.dll")),
    helper: requiredFile(join(sparseStage, "maestral-file-action.exe")),
    package: requiredFile(packagePath),
    managementScript: requiredFile(
      resolve(projectRoot, "src-tauri", "windows", "Manage-MaestralFileActions.ps1"),
    ),
    storeLogo: requiredFile(join(sparseStage, "Assets", "StoreLogo.png")),
    square44Logo: requiredFile(join(sparseStage, "Assets", "Square44x44Logo.png")),
    square150Logo: requiredFile(join(sparseStage, "Assets", "Square150x150Logo.png")),
  };
  process.stdout.write(
    `Built the ${nativeArchitecture} Explorer extension for the ${target} app target\n`,
  );
  return {
    architecture: nativeArchitecture,
    packageName,
    packagePath,
    config: fileActionBundleConfig(files, { certificateThumbprint, timestampUrl }),
  };
}

function normaliseThumbprint(value) {
  const thumbprint = value?.replaceAll(/\s/g, "").toUpperCase();
  if (!thumbprint || !/^[0-9A-F]{40}$/.test(thumbprint)) {
    throw new Error("Set MAESTRAL_WINDOWS_CERTIFICATE_THUMBPRINT to a valid thumbprint.");
  }
  return thumbprint;
}

function findCertificateSubject(thumbprint, environment) {
  const script = [
    `$thumbprint = '${thumbprint}'`,
    "$certificate = @(Get-ChildItem Cert:\\CurrentUser\\My, Cert:\\LocalMachine\\My) | Where-Object { $_.Thumbprint -eq $thumbprint } | Select-Object -First 1",
    "if (-not $certificate) { exit 3 }",
    "[Console]::Out.Write($certificate.Subject)",
  ].join("; ");
  const result = spawnSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", env: environment },
  );
  if (result.error) throw result.error;
  if (result.status === 3) return null;
  if (result.status !== 0) {
    throw new Error(
      result.stderr.trim() || `PowerShell failed to read the certificate with status ${result.status}`,
    );
  }
  return result.stdout.trim() || null;
}

function findWindowsSdkTool(name, configuredPath, environment) {
  if (configuredPath?.trim()) return requiredFile(resolve(configuredPath.trim()));

  const where = spawnSync("where.exe", [name], {
    encoding: "utf8",
    env: environment,
  });
  if (!where.error && where.status === 0) {
    const path = where.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (path) return requiredFile(path);
  }

  const query = spawnSync(
    "reg.exe",
    [
      "query",
      "HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots",
      "/v",
      "KitsRoot10",
    ],
    { encoding: "utf8", env: environment },
  );
  if (query.error) throw query.error;
  const match = /KitsRoot10\s+REG_\w+\s+(.+)$/m.exec(query.stdout);
  if (!match) throw new Error(`Could not find ${name} in the Windows SDK.`);

  const binRoot = join(match[1].trim(), "bin");
  const versions = readdirSync(binRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
  const toolArchitectures = [process.arch === "arm64" ? "arm64" : "x64", "x64", "x86"];
  for (const version of versions) {
    for (const architecture of [...new Set(toolArchitectures)]) {
      const candidate = join(binRoot, version, architecture, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`Could not find ${name} in the Windows SDK.`);
}

function xmlAttribute(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function verifySignedPackage(
  signTool,
  packagePath,
  certificateThumbprint,
  { allowUntrustedRoot, environment },
) {
  const strictVerification = spawnSync(signTool, ["verify", "/pa", "/v", packagePath], {
    cwd: projectRoot,
    env: environment,
    encoding: "utf8",
  });
  if (strictVerification.error) throw strictVerification.error;
  if (strictVerification.status === 0) {
    if (strictVerification.stdout) process.stdout.write(strictVerification.stdout);
    return;
  }
  if (!allowUntrustedRoot) {
    if (strictVerification.stdout) process.stderr.write(strictVerification.stdout);
    if (strictVerification.stderr) process.stderr.write(strictVerification.stderr);
    throw new Error(`${signTool} failed with status ${strictVerification.status}`);
  }

  const script = [
    "$signature = Get-AuthenticodeSignature -LiteralPath $env:MAESTRAL_VERIFY_PACKAGE",
    "if (-not $signature.SignerCertificate) { [Console]::Error.WriteLine('The package has no signer certificate.'); exit 3 }",
    "$actual = $signature.SignerCertificate.Thumbprint.Replace(' ', '').ToUpperInvariant()",
    "if ($actual -ne $env:MAESTRAL_VERIFY_THUMBPRINT) { [Console]::Error.WriteLine('The package signer does not match the configured certificate.'); exit 4 }",
    "if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::UnknownError) { [Console]::Error.WriteLine(('The package signature has status {0}.' -f $signature.Status)); exit 5 }",
    "$chain = [System.Security.Cryptography.X509Certificates.X509Chain]::new()",
    "$chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck",
    "$null = $chain.Build($signature.SignerCertificate)",
    "$statuses = @($chain.ChainStatus | ForEach-Object { $_.Status })",
    "if ($statuses.Count -eq 0 -or @($statuses | Where-Object { $_ -ne [System.Security.Cryptography.X509Certificates.X509ChainStatusFlags]::UntrustedRoot }).Count -ne 0) { [Console]::Error.WriteLine('The local certificate has a failure other than an untrusted self-signed root.'); exit 6 }",
  ].join("; ");
  const localVerification = spawnSync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      cwd: projectRoot,
      env: {
        ...environment,
        MAESTRAL_VERIFY_PACKAGE: packagePath,
        MAESTRAL_VERIFY_THUMBPRINT: certificateThumbprint,
      },
      encoding: "utf8",
    },
  );
  if (localVerification.error) throw localVerification.error;
  if (localVerification.status !== 0) {
    if (strictVerification.stdout) process.stderr.write(strictVerification.stdout);
    if (strictVerification.stderr) process.stderr.write(strictVerification.stderr);
    throw new Error(
      localVerification.stderr.trim() ||
        `PowerShell failed to verify the local package with status ${localVerification.status}`,
    );
  }
  process.stdout.write(
    "Verified the local package signature and signer; its self-signed root is not trusted.\n",
  );
}

function requiredFile(path) {
  if (!existsSync(path)) throw new Error(`A Windows file-action build output is missing: ${path}`);
  return path;
}

function runChecked(command, args, { environment = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    env: environment,
    encoding: "utf8",
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with status ${result.status}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  buildWindowsFileActions({
    target: process.env.MAESTRAL_TARGET_TRIPLE,
    release: process.argv.includes("--release"),
  });
}
