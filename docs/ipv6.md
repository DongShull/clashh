# HarmonyOS IPv6 双栈调研与验收

## 使用范围

手机、平板和电脑默认只配置 IPv4。断开连接后，在设置中切换「IPv6 双栈（实验性）」，电脑端还需保存，随后重连。普通订阅不能自行打开 IPv6。替换式恢复会读取备份中显式保存的布尔开关，旧备份缺少该字段时保留本机值。电脑本地代理只影响使用代理的客户端，不能接管系统路由。

## 从系统到内核

| 环节 | 原有卡点与处理 | 依据 |
| --- | --- | --- |
| 系统 VPN | 原来只设置 IPv4。保留 172.19.0.1/30、0.0.0.0/0 和 172.19.0.2。开启后增加 fdfe:dcba:9876::1/126、::/0、fdfe:dcba:9876::2，设置 family 2 和 isIPv6Accepted。网卡创建失败走启动错误处理。 | [华为 VPN 扩展指南](https://developer.huawei.com/consumer/en/doc/harmonyOS-Guides/net-vpnextension/)，本地 API 26 SDK 的 @ohos.net.vpnExtension.d.ts 中 VpnConfig 与 @ohos.net.connection.d.ts 中 NetAddress，[ClashVpnService](../proxy_core/src/main/ets/core/ClashVpnService.ets) |
| gVisor | Go 已支持双栈，但外部 fd 路径会重新构造地址列表。仅写订阅的 inet6-address 无效。创建 TUN 前显式同步原生状态，重连关闭时也写 false。运行中的 TUN 拒绝热切换，避免网卡与 DNS 不一致。 | [ClashVpnAbility](../entry/src/main/ets/entryability/ClashVpnAbility.ets)、[tun.Start](../proxy_core/src/flclash/tun/tun.go)、[externalTunOptions](../proxy_core/src/flclash/tun/external_options.go) |
| mihomo | 顶层 ipv6 与 dns.ipv6 跟随用户。解析配置早于网卡建立，系统没有全局单播 IPv6 地址时，上游会清除虚拟前缀和 IPv6 假地址池。OHOS NAPI 初始化时在进程内设置 SKIP_SYSTEM_IPV6_CHECK，仍由顶层开关控制。此设置也适用于预览和本地代理。 | 锁定版本的 [parseIPV6](https://github.com/MetaCubeX/mihomo/blob/d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0/config/config.go) 与 [verifyIP6](https://github.com/MetaCubeX/mihomo/blob/d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0/config/utils.go)，[NAPI](../proxy_core/src/flclash/main_cgo.go) |
| DNS | fake-ip 模式默认补 fc00::/18，保留订阅自定义池，redir-host 不强制改模式。关闭时移除 IPv6 池和 TUN 前缀。继续劫持 TCP/UDP 53，通配判断对两种地址族都生效。不开额外 DNS 监听。 | [ConfigDefaults](../entry/src/main/ets/utils/ConfigDefaults.ts)、[DNS 中间件](https://github.com/MetaCubeX/mihomo/blob/d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0/dns/middleware.go)、[ShouldHijackDns](https://github.com/MetaCubeX/mihomo/blob/d3dadabf36a8bc9b957f3b023e2b41d47cc17cd0/listener/sing_tun/dns.go) |

## 防泄漏边界

双栈默认路由把普通 IPv6 流量送进 TUN，再按规则选择代理、直连或拒绝。原有出口套接字保护继续生效。直连规则、节点解析和指定上游可能使用本地网络。Fake AAAA 只提供域名映射，IPv6 字面地址、直连和真实 AAAA 最终仍需相应出口可达。自定义池需要避开本地网段和虚拟接口。

关闭时不增加 IPv6 路由，设置 isIPv6Accepted=false，并抑制内核普通 AAAA 应答。SDK 只声明该字段表示是否支持 IPv6。无法据此保证所有机型阻断旁路。hosts 覆盖、已有 DNS 缓存、硬编码地址及应用自带 DoH/DoT 不受普通 AAAA 过滤完全约束。加密 DNS 连接仍按路由分流。未实现系统级断网保护，VPN 停止或切网时不能承诺零泄漏。

## 验收

自动化覆盖系统配置对象、开关与预览、配置序列化、备份校验、gVisor 内存链路 TCP 和 mihomo DNS。宿主机测试不包含真实 VPN 文件描述符或系统路由。需要在手机及 2in1 真机分别执行以下检查。

1. 在 IPv4、双栈和 IPv6/NAT64 网络上分别测试关闭、开启、再关闭。记录网卡地址、两族默认路由、DNS、切网与重连后的变化，验证 IPv4 站点和节点仍可用。
2. 通过两个虚拟 DNS 地址分别查询 A 和 AAAA，检查假地址映射、过滤域名、redir-host、TCP/UDP 53。对照上游抓包确认无意外明文 DNS。
3. 用可控双栈服务分别测试域名、IPv6 字面地址、TCP 和 QUIC，比较代理、直连、拒绝规则对应的出口和连接记录。验证无 IPv6 出口时的失败或回退行为。
4. 在上游观察关闭状态、VPN 建立失败、撤销授权、切网和中断期间的 IPv6 与加密 DNS 流量。若系统仍放行旁路，不能把关闭开关用作防火墙。
