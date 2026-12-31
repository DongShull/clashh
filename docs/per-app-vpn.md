# 分应用代理

手机、平板在设置的高级选项打开“分应用代理”，桌面在网络设置打开。选常用应用或粘贴鸿蒙包名，每行一个，也支持空格和中英文逗号、分号。可直接删除文本中的包名。包名区分大小写。候选来自[华为第三方图标适配表](https://developer.huawei.com/consumer/cn/doc/content/icons_designguide_scope_thirdicons-0000002771946006)，不代表已安装。开发设备可用 `hdc shell bm dump -a` 核对。勿假定 Android 包名相同。

| 选择 | 创建系统 VPN 时的覆写 |
| --- | --- |
| 全部应用（默认，保存清空选择） | 不设置过滤字段 |
| 仅所选应用进入 VPN | trustedApplications |
| 所选应用绕过 VPN | blockedApplications |

两种过滤模式都要求 1–256 个不同包名。保存后断开并重新连接，单独重载订阅不会重建网卡。进入 VPN 的流量仍遵循路由范围及内核模式、订阅规则和国内直连设置。绕过的应用使用系统网络，不受此隧道保护。应用自己指定的 HTTP/SOCKS 代理仍可生效。错误或未安装的包名可能无法匹配，特别是仅选模式可能使目标应用直接联网。不要把此功能当作阻断联网的防火墙。

## API 和权限

- [vpnExtension.VpnConfig](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/js-apis-net-vpnextension) 从 API 11 起接受两种互斥包名数组。API 23 起上限从 64 升至 256。本项目最低 HarmonyOS 6.1 API 23，目标 API 26。沿用已有 vpn 扩展、系统 VPN 授权及网络权限，过滤字段不要求额外包查询权限或 ACL。PC 仍需设备支持并成功授权 TUN。
- [bundleManager](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/js-apis-bundlemanager) 的自查询只能描述自身。SDK 26 的 getBundleNameByUid 需要 GET_BUNDLE_INFO_PRIVILEGED 或系统应用的 GET_BUNDLE_INFO，且前提是已有 UID。指定包查询受可见性和权限限制，无法从一个 TUN 数据包推导发起者。canOpenLink 只能按声明的 scheme 查询链接能力。
- [应用列表权限说明](https://developer.huawei.com/consumer/cn/forum/topic/0204233142133976317)中，GET_INSTALLED_BUNDLE_LIST 属系统能力。API 26 的 getInstalledBundleList 面向 PC/2in1 企业场景，需要 ENTERPRISE_GET_INSTALLED_BUNDLE_LIST 及相应企业签名和 ACL 授权。消费版不声明这些权限，不枚举或上传设备应用。
- 独立全局设置保存在私有 filesDir/per_app_proxy.json，不改订阅、不参与通用备份。UI 串行写临时文件并替换，VPN 扩展每次启动读取快照。文件缺失、读失败或无法解析时按默认全部进入 VPN 处理。订阅 provider 不得引用该文件和临时文件。

## 内核取舍

核对仓库锁定的 [mihomo v1.19.36](https://github.com/MetaCubeX/mihomo/tree/d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0) 和 CI 的 [go-ohos](https://github.com/star4277/ohos-go/blob/19667c7abfc332f848b5bd1f293e4aeb0e9991a9/src/internal/goos/zgoos_openharmony.go)。

- [UID 和 PROCESS-NAME](https://wiki.metacubex.one/zh/config/rules/) 依赖连接元数据。rules/common/uid.go 接受 Linux、Android，此工具链对 openharmony 暴露的 runtime.GOOS 为 linux。能解析规则不保证命中。tunnel/tunnel.go 调用 component/process/process_linux.go，经 netlink、/proc 查询 socket 和进程，普通沙箱不能依赖跨应用可见性。Android 包名匹配行为不应推断到鸿蒙。lib_linux.go 的 SetProcessMap 也不提供连接归属。
- [TUN include-uid / exclude-uid](https://wiki.metacubex.one/zh/config/inbound/tun/) 依赖系统路由能力。此处由扩展创建网卡并交付 fd，profile_runtime.go 和 config_update.go 关闭 AutoRoute。故不注入这些字段或进程规则。需要按目的站点分流时仍可用 DOMAIN-SUFFIX 等规则，多个应用共享域名时无法区分。

## 真机验收

用两个已知包名的浏览器，在全局代理且出口与直连不同的条件下访问同一 IP 查询页。先测全部，再仅选 A，再绕过 A，每次重连并新建连接。预期分别为两者进入 VPN、仅 A 进入、仅 B 进入。比对连接日志和出口，验证切换订阅、重启后保持选择，最后切回全部。另测无效包名、VPN 授权取消、桌面本地代理和中英文切换。
