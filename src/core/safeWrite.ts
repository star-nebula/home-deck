/**
 * data.json 的备份 + 原子写，不依赖 Obsidian UI：适配器由调用方注入，
 * 插件运行时接 Obsidian 的 DataAdapter，Node 单测里接内存实现。
 */
export interface SafeWriteAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface SafeWriteResult {
  /** 已把写入前的原内容备份到 backupPath。 */
  backedUp: boolean;
}

/**
 * 覆盖 targetPath 前先把现有内容备份到 backupPath（只留一份、覆盖式），
 * 再经 tmpPath 写入并重命名，避免写一半损坏原文件。
 * targetPath 尚不存在时不备份（首次安装路径）；读不出现有内容时拒绝写入。
 */
export async function backupAndAtomicWrite(
  adapter: SafeWriteAdapter,
  targetPath: string,
  nextContent: string,
  backupPath: string,
  tmpPath: string
): Promise<SafeWriteResult> {
  let backedUp = false;
  if (await adapter.exists(targetPath)) {
    let current: string;
    try {
      current = await adapter.read(targetPath);
    } catch (error) {
      throw new Error(`Home Deck: cannot read existing ${targetPath}, refusing to overwrite (${String(error)})`);
    }
    if (current !== nextContent) {
      await adapter.write(backupPath, current);
      backedUp = true;
    }
  }
  await adapter.write(tmpPath, nextContent);
  await adapter.rename(tmpPath, targetPath);
  return { backedUp };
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
