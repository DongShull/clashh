# kernel

本目录记录**公开源码构建**所用的内核版本锁定、补丁与源码打包方式。内核源码不直接提交到仓库。

## 先分清两种内核

| 来源 | 说明 | 是否在本仓库构建 |
| --- | --- | --- |
| 公开源码内核 | [mihomo](https://github.com/MetaCubeX/mihomo) 锁定提交 + 本项目补丁，与 `proxy_core/src/flclash` 封装一起编译为 `libflclash.so` | 是，`./build.sh arm64` |
| 历史测试包内核（versionCode 1000009） | 预编译的 ClashBox core（Go module `core`，commit `a32f039`），本仓库无其源码，也无法复现 | 否 |

公开源码构建不能复现旧的第三方预编译内核；对应源码与许可说明见 [NOTICE.md](../NOTICE.md)。
[GitHub Releases](https://github.com/LanceC417/clashh/releases) 提供未签名开发者构建和对应内核源码。不单独分发历史测试包内核。

## 目录与生成物

| 路径 | 说明 |
| --- | --- |
| `proxy_core/src/flclash/core/` | `./init_core.sh` 生成的构建用源码（锁定提交 + 补丁），不提交 |
| `mihomo/` | 本地 mihomo `Alpha` 参考源码（不跟踪）；`./init_core.sh local` 会把 `core/` 链接到它 |
| `upstream.sh` | 内核版本锁定（仓库、分支、提交） |
| `patches/` | 本项目对 mihomo 的补丁 |

`libflclash.so` 由 mihomo 内核与 `proxy_core/src/flclash` 封装一起编译。mihomo 以 GPL-3.0 发布，
本目录同时用于保证“对应源码”可复现并可供分发。

## 版本锁定

| 项 | 值 |
| --- | --- |
| 上游仓库 | <https://github.com/MetaCubeX/mihomo> |
| 分支 | `Alpha` |
| 提交 | `f295ba6da4928af24f6f4c15f732e728b045db0a` |
| 关于页版本 | mihomo v1.19.30+8 (Alpha) |
| 补丁 | `patches/0001-request-notify.patch`、`patches/0002-provider-cache-isolation.patch` |

应用内版本标识是对应上游稳定版的可读说明：锁定提交相对 [v1.19.30](https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.30) [领先 8 个提交、落后 0 个](https://github.com/MetaCubeX/mihomo/compare/v1.19.30...f295ba6da4928af24f6f4c15f732e728b045db0a)，不是未修改的正式版；本项目额外应用下列补丁。升级时须同步核对版本基线、领先提交数及锁定提交。

补丁内容：在 `tunnel/statistic` 增加 `RequestNotify` 回调，供没有 HTTP Controller 的原生客户端
记录“请求记录”页面数据（9 行，2 个文件）。

`0002-provider-cache-isolation.patch`：新增 `constant/provider_cache.go` 独立 provider 缓存路径与
清理原语；HTTP 代理/规则 provider 忽略订阅声明的 `path`，由内核按配置命名空间、供应商类型、
供应商名称与 URL hash 生成 `provider-cache/<kind>/<namespace-hash>/<name-hash>/<url-hash>.yaml`
（URL 改变即换新缓存，不自动删除旧文件）；file provider 保留合法 homeDir 根/子目录普通文件，
但拒绝 `profiles/**`、`provider-cache/**`、`geo/**`、`.cache/**`、`config.yaml`、`cache.db` 等业务路径、
父目录穿越、绝对路径与符号链接逃逸；HTTP 缓存读写与发布带符号链接防护和更新守卫，旧配置的
刷新不会写入新配置状态；`config.ParseWithOptions`/`ParseRawConfigWithOptions` 支持独立解析
namespace 与验证模式（跳过全局运行态与 Geo 初始化/下载、不打开 fake-ip `cache.db`）。

## 初始化源码

```bash
cd proxy_core/src/flclash
./init_core.sh          # 克隆锁定提交并应用 kernel/patches/ 下的补丁
```

`./init_core.sh` 需要访问 GitHub（`git fetch` 锁定提交，失败时回退到 `Alpha` 分支再 checkout）。
`kernel/patches/*.patch` 会按文件名顺序全部应用（0001 后再 0002）；成功后检查
`core/tunnel/statistic/request_notify.go` 的 `DefaultRequestNotify` 与
`core/constant/provider_cache.go` 的 `ProviderCachePath` 是否存在。

`./init_core.sh local` 不联网，改为把 `core/` 链接到仓库根的 `mihomo/`，用于本地开发调试；
需要自行保证该源码已包含补丁。

## 构建

当前源码使用 [ohos-go v1.26.5-beta1](https://github.com/star4277/ohos-go/tree/19667c7abfc332f848b5bd1f293e4aeb0e9991a9)，提交 `19667c7abfc332f848b5bd1f293e4aeb0e9991a9`。这是社区移植的预发布工具链，已发布的历史安装包沿用原有构建记录。按[从零构建](../docs/guide/zero-to-device-install.md)准备。Go 1.26 不允许直接覆盖模块缓存内文件，脚本在独立临时 vendor 副本上应用 overlay，使用 `-trimpath -buildvcs=false`，完成后清理副本。

前置条件：DevEco Studio（API 26 / 26.0.0 SDK 与 NDK）、go-ohos 工具链。完整环境与排错见
[docs/build.md](../docs/build.md)。

```bash
cd proxy_core/src/flclash
export OHOS_NATIVE_HOME=/path/to/DevEco-Studio/sdk/default/openharmony/native
export GO_OHOS=/path/to/go-ohos
./build.sh arm64
# 产物：proxy_core/libs/arm64-v8a/libflclash.so
```

构建配方（`build.sh` 以仓库实际内容为准）：

| 参数 | 值 |
| --- | --- |
| GOOS / GOARCH | `openharmony` / `arm64` |
| CGO | `CGO_ENABLED=1`，CC 为 OHOS clang（`--target=aarch64-linux-ohos` + sysroot） |
| 构建模式 | `-buildmode=c-shared` |
| 构建标签 | `-tags "ohos with_gvisor"` |
| 优化与符号 | 启用默认编译优化，`-trimpath -buildvcs=false -ldflags "-s -w"` |

构建完成后按下方方法核对内核产物及 HAP 引用，VPN/TUN 功能还需在目标设备上测试。

## 验证产物

```bash
file proxy_core/libs/arm64-v8a/libflclash.so
go version -m proxy_core/libs/arm64-v8a/libflclash.so
nm -D --defined-only proxy_core/libs/arm64-v8a/libflclash.so | grep InitializeModule
```

NAPI 方法名（如 `startListener`、`stopListener`、`setFdMap`、`startTun`）通过 JS 入口注册，
通常不体现为 ELF 动态符号，因此以 `InitializeModule` 与 `go version -m` 的构建元数据为准。
如需确认 HAP 内实际引用的内核，用 `unzip -l` 检查 `libs/arm64-v8a/libflclash.so`，并用
`unzip -p` 取出后比较 BuildID / `go version -m`；hvigor 可能 strip 产物，sha256 与本地发布
文件不同不代表是不同构建。

## 升级内核

1. 在本地 mihomo 仓库把补丁 rebase 到新版本；
2. 修改 `upstream.sh` 中的 `MIHOMO_COMMIT`；
3. 重新导出补丁（保留 0001：`git format-patch -1 <新提交> --stdout > kernel/patches/0001-request-notify.patch`）；
   将 `0002-provider-cache-isolation.patch` rebase 到新版本并重新导出为 `kernel/patches/` 下的后续编号补丁；
4. 初始化、完整构建一次，并在真机验证请求记录、VPN/TUN 等受影响功能。

## 发布源码包

GPL-3.0 要求分发编译产物时提供对应源码。若分发**公开源码构建**的 HAP，发版时执行：

```bash
./scripts/package-kernel-source.sh <版本号>
```

生成 `dist/clashh-kernel-src-<版本号>.tar.gz`（含锁定提交的 mihomo 源码、补丁、`proxy_core`
封装与构建脚本），与 HAP 上传到同一个 Release。

**边界**：该源码包不包含、也不适用于历史测试包（1000009）中的预编译 ClashBox core；详见
[NOTICE.md](../NOTICE.md)。

## 许可证状态

mihomo 采用 GPL-3.0，其源码与补丁随本仓库/源码包提供。ClashBox 上游为 GPL-3.0，但历史预编译 core 的对应源码及部分 UI 资源的
授权仍需逐项确认，不能作为已满足义务的依据；待确认清单见 [NOTICE.md](../NOTICE.md)。

## 桌面分支原生桥构建与验收

桌面端日志环形缓冲 / Provider 更新依赖本分支新的 NAPI 接口（`drainLogs`、`updateProvider` 等）。
旧版预编译库不能作为该分支的发布输入。Go 工具链复现基线为
`https://github.com/star4277/ohos-go.git` 的提交
`19667c7abfc332f848b5bd1f293e4aeb0e9991a9`（Go 1.26.5 beta1），
mihomo 使用 `kernel/upstream.sh` 固定提交与补丁；NDK 使用 HarmonyOS API 26。
先按上述初始化及构建步骤使用固定工具链，从当前检出源码构建，再执行：

```sh
python3 scripts/check-desktop-native-artifact.py --record
python3 scripts/check-desktop-native-artifact.py
```

校验脚本记录当前本地动态库 SHA-256 与经过审核固定的内核编译输入指纹（按内容校验，不依赖内部开发分支历史）；
缺少产物、指纹不匹配、缺少关键桥方法注册字符串时均失败。
这不是完整 ABI 检验，不替代原生桥回归与目标设备测试。`--record` 仅限确认由当前源代码构建后使用。
侧车 manifest 与库均在被忽略的 `proxy_core/libs/`，其他开发机必须重新构建。
最终 HAP 内的 strip 产物按 BuildID/Go 构建元数据核验，不要求和本地发布库哈希相同。
