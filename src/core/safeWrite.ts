/**
 * data.json 的备份 + 落盘，不依赖 Obsidian UI：适配器由调用方注入，
 * 插件运行时接 Obsidian 的 DataAdapter，Node 单测里接内存实现。
 *
 * 真机约束（Obsidian 1.15.1 / Windows 实测）：adapter.rename() 在目标文件
 * 已存在时直接拒绝（"Destination file already exists!"）。因此 data.json
 * 不走 tmp+rename——直接整文件写入；rename 只用于不存在的目标（bak.tmp → bak）。
 */
export interface SafeWriteAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** 删除文件；不提供时无法清理 tmp 残留（调用方自行兜底）。 */
  remove?: (path: string) => Promise<void>;
}

export interface SafeWriteResult {
  /** 已把写入前的原内容备份到 backupPath。 */
  backedUp: boolean;
}

/**
 * 覆盖 targetPath 前先把现有内容备份到 backupPath（只留一份、覆盖式），
 * 然后直接写入 targetPath（不用 tmp+rename：真机 rename 拒绝覆盖已存在文件）。
 * targetPath 尚存在但读不出现有内容时拒绝写入；内容相同时不写任何文件。
 *
 * 备份路径走 tmp+remove+rename：先写 backupTmpPath，删旧 backupPath，
 * 再 rename（目标此时已不存在，真机允许）；任一步抛错就回退成直接整文件
 * 覆盖 backupPath——备份丢失不影响主数据。
 */
export async function backupAndAtomicWrite(
  adapter: SafeWriteAdapter,
  targetPath: string,
  nextContent: string,
  backupPath: string,
  backupTmpPath: string
): Promise<SafeWriteResult> {
  let backedUp = false;
  if (await adapter.exists(targetPath)) {
    let current: string;
    try {
      current = await adapter.read(targetPath);
    } catch (error) {
      throw new Error(`Home Deck: cannot read existing ${targetPath}, refusing to overwrite (${String(error)})`);
    }
    if (current === nextContent) return { backedUp };
    await writeBackup(adapter, backupPath, backupTmpPath, current);
    backedUp = true;
  }
  await adapter.write(targetPath, nextContent);
  return { backedUp };
}

/** 备份走 tmp + remove + rename；失败回退为直接覆盖备份文件（备份次要，不许拖垮主写入）。 */
async function writeBackup(
  adapter: SafeWriteAdapter,
  backupPath: string,
  backupTmpPath: string,
  current: string
): Promise<void> {
  try {
    await adapter.write(backupTmpPath, current);
    if (await adapter.exists(backupPath)) {
      if (!adapter.remove) throw new Error("adapter has no remove; falling back to direct write");
      await adapter.remove(backupPath);
    }
    await adapter.rename(backupTmpPath, backupPath);
    return;
  } catch (error) {
    console.warn("Home Deck: atomic backup failed, falling back to direct backup write", error);
  }
  try {
    await adapter.write(backupPath, current);
  } catch (error) {
    // 备份失败不阻塞主数据写入。
    console.warn("Home Deck: failed to write backup file", error);
  }
}

/**
 * 把 targetPath 的现有字节原样复制到 backupPath（只留一份、覆盖式）。
 * 用于「文件存在但读不出页面」时的保护模式：不动原文件，只留恢复线索。
 */
export async function backupExistingFile(
  adapter: SafeWriteAdapter,
  targetPath: string,
  backupPath: string
): Promise<boolean> {
  const current = await adapter.read(targetPath);
  await adapter.write(backupPath, current);
  return true;
}

/**
 * 启动时清理历史版本（0.0.4 的 tmp+rename 失败）留下的 tmp 残留。
 * 清理失败只警告，不阻塞插件加载。
 */
export async function cleanupStaleTmpFiles(
  adapter: SafeWriteAdapter,
  paths: string[]
): Promise<void> {
  if (!adapter.remove) return;
  for (const path of paths) {
    try {
      if (await adapter.exists(path)) {
        await adapter.remove(path);
      }
    } catch (error) {
      console.warn(`Home Deck: failed to clean up stale temp file ${path}`, error);
    }
  }
}
