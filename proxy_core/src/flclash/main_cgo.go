//go:build cgo && ohos

// main_cgo.go：Go 内核的 NAPI 入口
// 使用 ohos-napi 库直接把 Go 函数导出为 ArkTS 可调用的 NAPI 接口
//（参照 ClashBox 的 proxy_core/src/flclash/main_cgo.go 的导出契约，独立实现）

package main

import (
	"clashh/core/state"
	"clashh/core/tunprobe"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	napi "github.com/likuai2010/ohos-napi"
	"github.com/likuai2010/ohos-napi/entry"
	"github.com/likuai2010/ohos-napi/js"
	"github.com/metacubex/gvisor/pkg/tcpip/link/fdbased"
	"github.com/metacubex/mihomo/component/dialer"
	"github.com/metacubex/mihomo/listener"
	mlog "github.com/metacubex/mihomo/log"
	"github.com/metacubex/mihomo/tunnel"
)

// ---------------------------------------------------------------------------
// 内核生命周期
// ---------------------------------------------------------------------------

func safeResolve(promise *js.Promise, value any) {
	defer func() { _ = recover() }()
	promise.Resolve(value)
}

func safeReject(promise *js.Promise, err any) {
	defer func() { _ = recover() }()
	promise.Reject(err)
}

// initClash：初始化内核（设置 homeDir、版本）
func initClash(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return false
	}
	homeDirStr, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if len(homeDirStr) == 0 || len(homeDirStr) > MaxNativePathBytes {
		return false
	}
	return handleInitClash(homeDirStr)
}

// startTun runs after the extension installs its thread-safe socket protector
// and protects the process. Native startup itself does not wait on a JS callback.
func startTun(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		mlog.Warnln("startTun 缺少 fd 参数")
		return false
	}
	tunFd, _ := napi.GetValueInt32(env.Env, args[0].Value)
	if !validTunFd(tunFd) {
		mlog.Warnln("startTun 收到无效 fd: %d", tunFd)
		return false
	}
	return StartTUN(int(tunFd))
}

func getTunStartupStatus(env js.Env, this js.Value, args []js.Value) any {
	return TunStartupStatus()
}

// stopTun：停止 TUN 隧道；出站保护由扩展在确认系统 VPN 消失后释放。
func stopTun(env js.Env, this js.Value, args []js.Value) any {
	StopTun()
	return nil
}

// startListener：按当前配置创建代理监听器（HTTP/SOCKS/混合端口等）。
// 必须在 TUN 启动前后由 App 显式调用，避免 updateConfig 阶段重建 TUN。
func startListener(env js.Env, this js.Value, args []js.Value) any {
	return handleStartListener()
}

// stopListener：关闭代理监听器（不关闭 TUN）。
func stopListener(env js.Env, this js.Value, args []js.Value) any {
	return handleStopListener()
}

// forceGc：强制 GC
func forceGc(env js.Env, this js.Value, args []js.Value) any {
	handleForceGc()
	return nil
}

// shutdownClash：关闭隧道并释放内核运行状态
func shutdownClash(env js.Env, this js.Value, args []js.Value) any {
	handleShutdown()
	return nil
}

// loadConfig：从应用 profiles 目录加载指定配置；成功后基于文件内容 hash 签发新运行身份。
func loadConfig(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return `{"status":"invalid","error":"缺少配置 id"}`
	}
	profileID, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if !validNativeID(profileID) {
		return `{"status":"invalid","error":"配置 id 无效"}`
	}
	if err := loadProfileConfig(profileID); err != nil {
		return updateConfigResult(err)
	}
	return `{"status":"ok"}`
}

// getRuntimeIdentity：同步返回 Go 内核当前实际生效的配置身份（JSON 字符串）。
func getRuntimeIdentity(env js.Env, this js.Value, args []js.Value) any {
	return activeRuntimeIdentity.identityJSON()
}

// validateConfig：校验配置
func validateConfig(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		safeResolve(promise, validateConfigResult(fmt.Errorf("缺少配置参数")))
		return promise
	}
	paramsString, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	bytes := []byte(paramsString)
	if nativeConfigTooLarge(bytes) {
		safeResolve(promise, validateConfigResult(fmt.Errorf("配置参数过大")))
		return promise
	}
	go func() {
		safeResolve(promise, handleValidateConfig(bytes))
	}()
	return promise
}

// updateConfig：更新配置
func updateConfig(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		safeResolve(promise, updateConfigResult(fmt.Errorf("缺少配置参数")))
		return promise
	}
	paramsString, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	bytes := []byte(paramsString)
	if nativeConfigTooLarge(bytes) {
		safeResolve(promise, updateConfigResult(fmt.Errorf("配置参数过大")))
		return promise
	}
	go func() {
		safeResolve(promise, handleUpdateConfig(bytes))
	}()
	return promise
}

// ---------------------------------------------------------------------------
// 数据查询
// ---------------------------------------------------------------------------

// getProxies：获取代理列表
func getProxies(env js.Env, this js.Value, args []js.Value) any {
	return handleGetProxies()
}

// getTraffic：获取实时流量
func getTraffic(env js.Env, this js.Value, args []js.Value) any {
	return handleGetTraffic(true)
}

// getTotalTraffic：获取总流量
func getTotalTraffic(env js.Env, this js.Value, args []js.Value) any {
	return handleGetTotalTraffic(true)
}

// resetTraffic：重置流量统计
func resetTraffic(env js.Env, this js.Value, args []js.Value) any {
	handleResetTraffic()
	return nil
}

// changeProxy：切换代理节点。成功 Resolve 空串，失败 Resolve 错误文本（与 App 契约一致）。
func changeProxy(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		safeResolve(promise, changeProxyError("缺少切换参数"))
		return promise
	}
	paramsString, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if nativeArgTooLarge([]byte(paramsString)) {
		safeResolve(promise, changeProxyError("切换参数过大"))
		return promise
	}
	go func() {
		handleChangeProxy(paramsString, func(value string) {
			safeResolve(promise, value)
		})
	}()
	return promise
}

// Only setup and snapshot reads are synchronous. Network I/O runs in execute.
func bandwidthTest(env js.Env, this js.Value, args []js.Value) any {
	if len(args) == 2 {
		action, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
		data, _ := napi.GetValueStringUtf8(env.Env, args[1].Value)
		if !nativeArgTooLarge([]byte(data)) {
			return handleBandwidth(action, data)
		}
	}
	return handleBandwidth("", "")
}

func aiProbe(env js.Env, this js.Value, args []js.Value) any {
	if len(args) == 2 {
		action, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
		data, _ := napi.GetValueStringUtf8(env.Env, args[1].Value)
		if !nativeArgTooLarge([]byte(data)) {
			return handleAIProbe(action, data)
		}
	}
	return handleAIProbe("", "")
}

// asyncTestDelay：延迟测试
func asyncTestDelay(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		safeResolve(promise, delayResult(-1))
		return promise
	}
	paramsString, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if nativeArgTooLarge([]byte(paramsString)) {
		safeResolve(promise, delayResult(-1))
		return promise
	}
	handleAsyncTestDelay(paramsString, func(value string) {
		safeResolve(promise, value)
	})
	return promise
}

// getConnections：获取连接列表
func getConnections(env js.Env, this js.Value, args []js.Value) any {
	return handleGetConnections()
}

// closeConnections：关闭全部连接
func closeConnections(env js.Env, this js.Value, args []js.Value) any {
	return handleCloseConnections()
}

// closeConnection：关闭指定连接
func closeConnection(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return false
	}
	connectionID, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if !validNativeID(connectionID) {
		return false
	}
	return handleCloseConnection(connectionID)
}

// getExternalProviders：获取外部供应商
func getExternalProviders(env js.Env, this js.Value, args []js.Value) any {
	return handleGetExternalProviders()
}

// updateExternalProvider：异步刷新指定外部供应商（成功返回空串，失败返回脱敏错误文本）
// 可选第二参数为身份 JSON 字符串；旧单参调用捕获调用瞬间的当前身份快照，并在刷新结束后复验。
func updateExternalProvider(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		safeResolve(promise, "provider name required")
		return promise
	}
	name, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if !validProviderName(name) {
		safeResolve(promise, "invalid provider name")
		return promise
	}
	assertion := activeIdentityAssertion()
	if len(args) > 1 {
		identityJSON, _ := napi.GetValueStringUtf8(env.Env, args[1].Value)
		decoded, err := decodeIdentityValue(identityJSON)
		if err != nil {
			promise.Resolve(newIdentityMismatchError("身份参数格式错误").Error())
			return promise
		}
		assertion = decoded
	}
	handleUpdateExternalProvider(name, assertion, func(errMsg string) {
		promise.Resolve(errMsg)
	})
	return promise
}

// getVpnOptions：获取 VPN 选项
func getVpnOptions(env js.Env, this js.Value, args []js.Value) any {
	return GetVpnOptions()
}

// getVersion：获取内核版本
func getVersion(env js.Env, this js.Value, args []js.Value) any {
	return fmt.Sprintf(`{"version":%q}`, Version)
}

// getMemory：获取 Go 内存占用（异步执行，避免 ReadMemStats STW 阻塞 JS 线程）
func getMemory(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	go func() {
		handleGetMemory(func(value string) {
			safeResolve(promise, value)
		})
	}()
	return promise
}

func getRequestList(env js.Env, this js.Value, args []js.Value) any {
	return handleGetRequestList()
}

func clearRequestList(env js.Env, this js.Value, args []js.Value) any {
	handleClearRequestList()
	return nil
}

// setState：设置状态（TUN IP 等）。限制大小，避免异常 JSON 占用或污染状态。
func setState(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return nil
	}
	paramsString, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if len(paramsString) == 0 || len(paramsString) > MaxNativeJSONBytes {
		mlog.Warnln("setState 参数长度无效: %d", len(paramsString))
		return nil
	}
	if err := json.Unmarshal([]byte(paramsString), state.CurrentState); err != nil {
		mlog.Warnln("setState 解析失败: %v", err)
	}
	return nil
}

// setMode：切换 mihomo 的 rule/global/direct 运行模式
func setMode(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return false
	}
	modeString, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	mode, ok := tunnel.ModeMapping[strings.ToLower(strings.TrimSpace(modeString))]
	if !ok {
		return false
	}
	tunnel.SetMode(mode)
	return true
}

// setMixedPort：更新 HTTP/SOCKS5 混合代理端口
func setMixedPort(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return false
	}
	port, _ := napi.GetValueInt32(env.Env, args[0].Value)
	if port < 1024 || port > 65535 {
		return false
	}
	listener.ReCreateMixed(int(port), tunnel.Tunnel)
	return true
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

// startLog：启动有界环形缓冲订阅。原 NAPI 回调参数保留仅为兼容旧调用，
// 不再跨线程持有 napi_value；ArkTS 改为轮询 drainLogs。
func startLog(env js.Env, this js.Value, args []js.Value) any {
	handleStartLog()
	return nil
}

// stopLog：退订并清空尚未拉取的日志。
func stopLog(env js.Env, this js.Value, args []js.Value) any {
	handleStopLog()
	return nil
}

// drainLogs：仅在 JS 线程同步返回一批已编码日志；可选参数为条数与字节预算。
func drainLogs(env js.Env, this js.Value, args []js.Value) any {
	maxItems := defaultLogDrainItems
	maxBytes := defaultLogDrainBytes
	if len(args) > 0 {
		if v, _ := napi.GetValueInt32(env.Env, args[0].Value); v > 0 {
			maxItems = int(v)
		}
	}
	if len(args) > 1 {
		if v, _ := napi.GetValueInt32(env.Env, args[1].Value); v > 0 {
			maxBytes = int(v)
		}
	}
	return handleDrainLogs(maxItems, maxBytes)
}

// updateProvider：异步更新指定供应商；成功 Resolve(nil)，失败以真实 err 文本 Reject。
// 可选第二参数为身份 JSON 字符串；旧单参调用捕获当前身份快照并在刷新结束后复验。
func updateProvider(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		promise.Reject("缺少供应商名称")
		return promise
	}
	name, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if !validProviderName(name) {
		promise.Reject("供应商名称无效")
		return promise
	}
	assertion := activeIdentityAssertion()
	if len(args) > 1 {
		identityJSON, _ := napi.GetValueStringUtf8(env.Env, args[1].Value)
		decoded, err := decodeIdentityValue(identityJSON)
		if err != nil {
			promise.Reject(newIdentityMismatchError("身份参数格式错误").Error())
			return promise
		}
		assertion = decoded
	}
	go func() {
		if err := handleUpdateProvider(name, assertion); err != nil {
			promise.Reject(err.Error())
			return
		}
		promise.Resolve(nil)
	}()
	return promise
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

// startIpc：启动 Unix socket RPC 服务
func startIpc(env js.Env, this js.Value, args []js.Value) any {
	if len(args) < 1 {
		return nil
	}
	path, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if !validIpcPath(path) {
		mlog.Warnln("startIpc 收到无效路径")
		return nil
	}
	go startIpcProxy(path)
	return env.ValueOf("")
}

// updateDns：更新系统 DNS。只在值实际变化时重载当前配置，随后清缓存。
func updateDns(env js.Env, this js.Value, args []js.Value) any {
	promise := env.NewPromise()
	if len(args) < 1 {
		promise.Reject("缺少 DNS 参数")
		return promise
	}
	dnsList, _ := napi.GetValueStringUtf8(env.Env, args[0].Value)
	if len(dnsList) > MaxNativeJSONBytes {
		promise.Reject("DNS 列表过长")
		return promise
	}
	go func() {
		if err := updateSystemDns(dnsList); err != nil {
			safeReject(promise, err.Error())
			return
		}
		safeResolve(promise, nil)
	}()
	return promise
}

// ---------------------------------------------------------------------------
// 模块注册
// ---------------------------------------------------------------------------

func init() {
	// Profiles are parsed before HarmonyOS creates the dual-stack VPN.
	// Preserve fake-ip-range6 on IPv4 uplinks too. parseIPV6 still checks
	// the profile's top-level IPv6 switch before consulting the system.
	if err := os.Setenv("SKIP_SYSTEM_IPV6_CHECK", "true"); err != nil {
		mlog.Warnln("IPv6 TUN initialization: %v", err)
	}
	dialer.DefaultSocketHook = protectOutboundSocket
	entry.Export("installSocketProtection", js.AsCallback(installSocketProtection))
	entry.Export("pauseSocketProtection", js.AsCallback(pauseSocketProtection))
	entry.Export("completeSocketProtection", js.AsCallback(completeSocketProtection))
	tunnel.RegisterClashHTCPProbe(tunprobe.ObserveTCPStage, tunprobe.ObserveGroupDialError)
	fdbased.RegisterRawIPTUNProbe(tunprobe.Enabled, tunprobe.RX, tunprobe.TX, tunprobe.RXError, tunprobe.TXError)
	entry.Export("initClash", js.AsCallback(initClash))
	entry.Export("getRuntimeIdentity", js.AsCallback(getRuntimeIdentity))
	entry.Export("startTun", js.AsCallback(startTun))
	entry.Export("getTunStartupStatus", js.AsCallback(getTunStartupStatus))
	entry.Export("getTunDiagnostics", js.AsCallback(func(env js.Env, this js.Value, args []js.Value) any {
		return tunprobe.SnapshotWithPayload(sampleTunPayload)
	}))
	entry.Export("stopTun", js.AsCallback(stopTun))
	entry.Export("startListener", js.AsCallback(startListener))
	entry.Export("stopListener", js.AsCallback(stopListener))
	entry.Export("forceGc", js.AsCallback(forceGc))
	entry.Export("shutdownClash", js.AsCallback(shutdownClash))
	entry.Export("loadConfig", js.AsCallback(loadConfig))
	entry.Export("validateConfig", js.AsCallback(validateConfig))
	entry.Export("updateConfig", js.AsCallback(updateConfig))
	entry.Export("getTraffic", js.AsCallback(getTraffic))
	entry.Export("getTotalTraffic", js.AsCallback(getTotalTraffic))
	entry.Export("resetTraffic", js.AsCallback(resetTraffic))
	entry.Export("getProxies", js.AsCallback(getProxies))
	entry.Export("changeProxy", js.AsCallback(changeProxy))
	entry.Export("bandwidthTest", js.AsCallback(bandwidthTest))
	entry.Export("aiProbe", js.AsCallback(aiProbe))
	entry.Export("asyncTestDelay", js.AsCallback(asyncTestDelay))
	entry.Export("getConnections", js.AsCallback(getConnections))
	entry.Export("closeConnections", js.AsCallback(closeConnections))
	entry.Export("closeConnection", js.AsCallback(closeConnection))
	entry.Export("getExternalProviders", js.AsCallback(getExternalProviders))
	entry.Export("updateExternalProvider", js.AsCallback(updateExternalProvider))
	entry.Export("getVpnOptions", js.AsCallback(getVpnOptions))
	entry.Export("getVersion", js.AsCallback(getVersion))
	entry.Export("getMemory", js.AsCallback(getMemory))
	entry.Export("getRequestList", js.AsCallback(getRequestList))
	entry.Export("clearRequestList", js.AsCallback(clearRequestList))
	entry.Export("setState", js.AsCallback(setState))
	entry.Export("setMode", js.AsCallback(setMode))
	entry.Export("setMixedPort", js.AsCallback(setMixedPort))
	entry.Export("updateDns", js.AsCallback(updateDns))
	entry.Export("startLog", js.AsCallback(startLog))
	entry.Export("stopLog", js.AsCallback(stopLog))
	entry.Export("drainLogs", js.AsCallback(drainLogs))
	entry.Export("updateProvider", js.AsCallback(updateProvider))
	entry.Export("startIpc", js.AsCallback(startIpc))
}

func main() {}
