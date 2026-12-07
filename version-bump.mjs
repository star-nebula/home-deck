// 版本落盘逻辑：可被 tests/core.test.ts 直接 import 测试；
// 仅当作为脚本直接执行（node version-bump.mjs）时才跑主流程。
// 注意：本文件是纯 JS（.mjs），类型信息只能用 JSDoc，不能写 TS 语法。
import { readFileSync, writeFileSync, existsSync } from "fs";

/**
 * 取值与校验：纯函数，不碰文件系统。
 * @param {{ envVersion?: string, packageVersion?: string, versions: Record<string, string> }} input
 * @returns {{ targetVersion?: string, failure?: "no-version"|"empty-version"|"undefined-version"|"polluted-versions" }}
 */
export function resolveTargetVersion(input) {
  const env = input.envVersion;
  const fromPackage = input.packageVersion;
  // 空串与非字符串一律视作「没有」；env 显式给了空串 / "undefined" 时报更具体的原因。
  if (env === "") return { failure: "empty-version" };
  if (env === "undefined") return { failure: "undefined-version" };
  const envOk = typeof env === "string" && env.length > 0;
  if (envOk) {
    if (Object.prototype.hasOwnProperty.call(input.versions, "undefined")) {
      return { failure: "polluted-versions" };
    }
    return { targetVersion: env };
  }
  // env 没有：走 package.json 兜底，同样拒绝空串与 "undefined"。
  if (fromPackage === "") return { failure: "empty-version" };
  if (fromPackage === "undefined") return { failure: "undefined-version" };
  if (typeof fromPackage !== "string" || fromPackage.length === 0) {
    return { failure: "no-version" };
  }
  if (Object.prototype.hasOwnProperty.call(input.versions, "undefined")) {
    return { failure: "polluted-versions" };
  }
  return { targetVersion: fromPackage };
}

/**
 * 写入内容计算：tab 缩进，manifest.version 与 versions[版本] 落盘，其余键不动。
 * @param {string} targetVersion
 * @param {string} manifestRaw
 * @param {string} versionsRaw
 * @returns {{ manifest: string, versions: string }}
 */
export function applyVersionBump(targetVersion, manifestRaw, versionsRaw) {
  const manifest = JSON.parse(manifestRaw);
  const minAppVersion = manifest.minAppVersion;
  manifest.version = targetVersion;
  const versions = JSON.parse(versionsRaw);
  versions[targetVersion] = minAppVersion;
  return {
    manifest: JSON.stringify(manifest, null, "\t"),
    versions: JSON.stringify(versions, null, "\t")
  };
}

/**
 * 读 package.json 的 version；读不到 / 解析失败 / 非字符串返回 undefined。
 * @param {string} packageJsonPath
 * @returns {string | undefined}
 */
export function readPackageVersion(packageJsonPath) {
  if (!existsSync(packageJsonPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

// 仅直接执行时跑主流程。
const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;
if (isDirectRun) {
  const envVersion = process.env.npm_package_version;
  const packageVersion = readPackageVersion("package.json");
  const rawVersions = readFileSync("versions.json", "utf8");
  const versions = JSON.parse(rawVersions);
  const resolution = resolveTargetVersion({ envVersion, packageVersion, versions });
  if (resolution.failure !== undefined || resolution.targetVersion === undefined) {
    const failure = resolution.failure;
    const reason =
      failure === "empty-version" ? "version is empty string" :
      failure === "undefined-version" ? 'version is the literal string "undefined" (npm_package_version missing?)' :
      failure === "polluted-versions" ? 'versions.json already contains the "undefined" key; remove it manually before bumping' :
      "no version: npm_package_version is unset and package.json has no version field";
    console.error(`version-bump: refusing to write. ${reason}`);
    process.exit(1);
  }
  const targetVersion = resolution.targetVersion;
  const output = applyVersionBump(targetVersion, readFileSync("manifest.json", "utf8"), rawVersions);
  writeFileSync("manifest.json", output.manifest);
  writeFileSync("versions.json", output.versions);
  process.stdout.write(`version-bump: manifest.version=${targetVersion}, versions[${targetVersion}] written\n`);
}
