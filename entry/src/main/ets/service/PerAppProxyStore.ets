import { bundleManager, common } from '@kit.AbilityKit';
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit';
import { fileIo } from '@kit.CoreFileKit';
import {
  defaultPerAppProxyConfig,
  isValidBundleName,
  normalizePerAppProxyConfig,
  PER_APP_STORE_FILE,
  PerAppProxyConfig,
  sanitizeBundleList,
  validatePerAppProxyForSave
} from './PerAppProxy';

let perAppWriteQueue: Promise<void> = Promise.resolve();

export interface InstalledAppProbeItem {
  bundleName: string;
  label: string;
}

export interface InstalledAppProbeResult {
  supported: boolean;
  /** 'ok' | 'unsupported_device' | 'acl_required' | 'error' */
  reason: string;
  apps: InstalledAppProbeItem[];
}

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
    const normalized: PerAppProxyConfig = {
      mode: config.mode,
      bundles: sanitizeBundleList(config.bundles as Object)
    };
    const errCode: string = validatePerAppProxyForSave(normalized);
    if (errCode.length > 0) {
      return Promise.reject(new Error(errCode));
    }
    const task: Promise<void> = perAppWriteQueue.then(() => this.writeInternal(normalized));
    perAppWriteQueue = task.catch(() => {});
    return task;
  }

  private async writeInternal(config: PerAppProxyConfig): Promise<void> {
    const tempPath: string = `${this.path}.tmp`;
    let file: fileIo.File | undefined;
    try {
      file = await fileIo.open(tempPath,
        fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
      await fileIo.write(file.fd, JSON.stringify(config));
      await fileIo.fsync(file.fd);
      await fileIo.close(file);
      file = undefined;
      try {
        await fileIo.rename(tempPath, this.path);
      } catch (error) {
        if ((error as BusinessError).code !== 13900015) {
          throw error as Error;
        }
        try {
          await fileIo.unlink(this.path);
        } catch (_) {
          // 目标不存在时忽略。
        }
        await fileIo.rename(tempPath, this.path);
      }
    } catch (error) {
      throw error as Error;
    } finally {
      if (file) {
        try {
          await fileIo.close(file);
        } catch (_) {}
      }
    }
  }
}

/**
 * 探测当前设备与签名是否已授予企业级应用列表权限（API 26 2in1 专属）。
 * 本应用不声明任何受限 ACL 权限，普通消费级构建会如实返回 acl_required / unsupported_device，
 * 绝不伪造成功或阻塞手动包名配置。
 */
export async function probeInstalledApps(): Promise<InstalledAppProbeResult> {
  try {
    if (deviceInfo.deviceType !== '2in1' || deviceInfo.sdkApiVersion < 26 ||
      !deviceInfo.apiAvailable('26.0.0')) {
      return { supported: false, reason: 'unsupported_device', apps: [] };
    }
    const list: Array<bundleManager.BundleInfo> = await bundleManager.getInstalledBundleList(
      bundleManager.BundleFlag.GET_BUNDLE_INFO_WITH_APPLICATION
    );
    const seen: Set<string> = new Set<string>();
    const apps: InstalledAppProbeItem[] = [];
    for (let i = 0; i < list.length; i++) {
      const info: bundleManager.BundleInfo = list[i];
      const name: string = info.name;
      if (!isValidBundleName(name) || seen.has(name)) continue;
      seen.add(name);
      const rawLabel: string = info.appInfo && typeof info.appInfo.label === 'string' ? info.appInfo.label : '';
      const label: string = rawLabel.length > 0 && !rawLabel.startsWith('$string:') ? rawLabel : name;
      apps.push({ bundleName: name, label });
    }
    apps.sort((a: InstalledAppProbeItem, b: InstalledAppProbeItem): number =>
      a.bundleName.localeCompare(b.bundleName));
    return { supported: true, reason: 'ok', apps };
  } catch (error) {
    const code: number = (error as BusinessError).code;
    if (code === 201) {
      return { supported: false, reason: 'acl_required', apps: [] };
    }
    return { supported: false, reason: 'error', apps: [] };
  }
}
