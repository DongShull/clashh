import { common } from '@kit.AbilityKit';
import { fileIo } from '@kit.CoreFileKit';
import {
  defaultPerAppProxyConfig,
  normalizePerAppProxyConfig,
  PER_APP_STORE_FILE,
  PerAppProxyConfig,
  sanitizeBundleList,
  validatePerAppProxyForSave
} from './PerAppProxy';

let perAppWriteQueue: Promise<void> = Promise.resolve();


/**
 * 分应用代理配置持久化存储：保存在应用 filesDir 的独立 JSON 文件中，
 * 供 UI 进程（手机/平板/电脑）与 ClashVpnAbility 扩展进程跨进程原子读写。
 */
export class PerAppProxyStore {
  private path: string;

  constructor(context: common.Context) {
    this.path = `${context.filesDir}/${PER_APP_STORE_FILE}`;
  }

  async read(): Promise<PerAppProxyConfig> {
    try {
      const parsed = JSON.parse(await fileIo.readText(this.path)) as Object;
      return normalizePerAppProxyConfig(parsed);
    } catch (_) {
      // 首次启动无文件或内容损坏时安全回落为「全部应用走代理」。
      return defaultPerAppProxyConfig();
    }
  }

  write(config: PerAppProxyConfig): Promise<void> {
    const errCode: string = validatePerAppProxyForSave(config);
    if (errCode.length > 0) return Promise.reject(new Error(errCode));
    const normalized: PerAppProxyConfig = {
      mode: config.mode,
      bundles: sanitizeBundleList(config.bundles)
    };
    const task: Promise<void> = perAppWriteQueue.then(() => this.writeInternal(normalized));
    perAppWriteQueue = task.catch(() => {});
    return task;
  }

  private async writeInternal(config: PerAppProxyConfig): Promise<void> {
    const tempPath: string = `${this.path}.tmp`;
    const file = await fileIo.open(tempPath,
      fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      const data = JSON.stringify(config);
      // All validated bundle names and mode strings are ASCII.
      if (await fileIo.write(file.fd, data) !== data.length) throw new Error('PER_APP_SHORT_WRITE');
      await fileIo.fsync(file.fd);
    } finally {
      await fileIo.close(file);
    }
    await fileIo.rename(tempPath, this.path);
  }
}
