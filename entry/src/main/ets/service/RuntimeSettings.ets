import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { deviceInfo } from '@kit.BasicServicesKit';

const STORE_NAME = 'clashh_settings';
const KEY_DOMESTIC_DIRECT = 'domesticDirect';
const KEY_IPV6 = 'ipv6';

/** 从设置页持久化、在连接时下发给内核的运行参数。 */
export interface RuntimeCoreSettings {
  mixedPort: number;
  dns: string;
  /** rule / global / direct；空串表示沿用配置文件里的 mode。 */
  mode: string;
  /** 规则模式下是否补国内直连规则。 */
  domesticDirect: boolean;
  /** 仅 PC 读取并下发的虚拟网卡 MTU，手机沿用固定 1400。 */
  mtu?: number;
  /** 是否启用 IPv6（默认关闭，保护现有 IPv4 连接行为）。 */
  ipv6?: boolean;
}

function normalizeMode(value: string): string {
  const mode = value.trim().toLowerCase();
  return mode === 'rule' || mode === 'global' || mode === 'direct' ? mode : '';
}

export async function loadRuntimeSettings(context: common.Context): Promise<RuntimeCoreSettings> {
  try {
    const store = await preferences.getPreferences(context, { name: STORE_NAME });
    // Preferences.get 返回 Promise；必须 await，否则会得到 "[object Promise]"。
    const portValue = await store.get('mixedPort', 7890);
    const dnsValue = await store.get('dns', '');
    const modeValue = await store.get('mode', '');
    const domesticValue = await store.get(KEY_DOMESTIC_DIRECT, true);
    const ipv6Value = await store.get(KEY_IPV6, false);
    const port = Number(portValue);
    const desktopMtu = deviceInfo.deviceType === '2in1' ? Number(await store.get('desktopMtu', 1400)) : undefined;
    return {
      mtu: desktopMtu === undefined ? undefined : (Number.isInteger(desktopMtu) && desktopMtu >= 1280 && desktopMtu <= 1500 ? desktopMtu : 1400),
      mixedPort: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 7890,
      dns: String(dnsValue).trim(),
      mode: normalizeMode(String(modeValue)),
      domesticDirect: Boolean(domesticValue),
      ipv6: ipv6Value === true
    };
  } catch (error) {
    console.warn('[RuntimeSettings] 读取设置失败: ' + (error as Error).message);
    return { mixedPort: 7890, dns: '', mode: '', domesticDirect: true, ipv6: false };
  }
}

// Preferences 是各页面共享的。按提交顺序串行完成 put 和 flush，写失败不阻塞后续切换。
let modeWriteTail: Promise<void> = Promise.resolve();

export async function saveRuntimeMode(context: common.Context, mode: string): Promise<void> {
  const normalized = normalizeMode(mode);
  if (normalized.length === 0) {
    return;
  }
  const write = modeWriteTail.then(async (): Promise<void> => {
    const store = await preferences.getPreferences(context, { name: STORE_NAME });
    await store.put('mode', normalized);
    await store.flush();
  });
  modeWriteTail = write.catch((): void => {});
  return write;
}
