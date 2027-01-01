//go:build ohos && cgo

// hub.go：内核功能处理器
// 每个 handle* 函数对应一个 NAPI 导出或 RPC 方法
package main

import (
	"clashh/core/state"
	tuncore "clashh/core/tun"
	"clashh/core/tunprobe"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"sync"
	"time"

	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/hub"
	"github.com/metacubex/mihomo/hub/executor"
	LC "github.com/metacubex/mihomo/listener/config"
	"github.com/metacubex/mihomo/listener/sing_tun"
	"github.com/metacubex/mihomo/log"
	"github.com/metacubex/mihomo/tunnel"
	"github.com/metacubex/mihomo/tunnel/statistic"
	"golang.org/x/sys/unix"
)

// ---------------------------------------------------------------------------
// 内核生命周期
// ---------------------------------------------------------------------------

// handleInitClash：初始化内核
func handleInitClash(homeDirStr string) bool {
	if homeDirStr == "" {
		return false
	}
	initHomeDir(homeDirStr)
	isInit = true
	log.Infoln("ClashH 内核初始化完成，homeDir=%s", homeDirStr)
	return true
}

// handleShutdown：关闭内核
func handleShutdown() bool {
	applyLock.Lock()
	defer applyLock.Unlock()
	defaultBandwidthManager.Cancel("")
	defaultAI.cancelAll()
	handleStopListener()
	StopTun()
	handleStopLog()
	executor.Shutdown()
	handleClearRequestList()
	// 停止后不再有“当前生效配置”，清空身份并拒绝旧 token 的写操作；token 序号保持递增不复用。
	activeRuntimeIdentity.clear()
	isInit = false
	return true
}

// handleForceGc：强制回收内存
func handleForceGc() {
	runtime.GC()
}

// ---------------------------------------------------------------------------
// TUN 隧道
// ---------------------------------------------------------------------------

// tunListener：当前 TUN 监听器
var (
	tunListener     *sing_tun.Listener
	tunGeneration   int64
	tunStartupState = "idle"
)

// TunStartupStatus distinguishes a queued native start from a usable listener.
func TunStartupStatus() string {
	tunLock.Lock()
	defer tunLock.Unlock()
	return tunStartupState
}

// StartTUN attaches the already-protected HarmonyOS extension process to
// the OS-owned VPN interface. Generation rejects a listener started after stop.
func StartTUN(fd int) bool {
	if fd <= 0 {
		log.Warnln("TUN fd 无效(%d)，拒绝启动 TUN", fd)
		return false
	}
	// 复制独立 FD 交由 Go 内核托管，避免 vpnConnection.destroy() 提前关闭原 fd
	// 后系统复用了同一描述符编号、晚到的 tun.Close() 误关新描述符。
	dupFd, err := unix.FcntlInt(uintptr(fd), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		log.Errorln("复制 TUN fd(%d) 失败: %v", fd, err)
		return false
	}

	tunLock.Lock()
	oldListener := tunListener
	tunListener = nil
	tunGeneration++
	generation := tunGeneration
	tunStartupState = "starting"
	cfg := getCurrentConfig()
	if cfg != nil && cfg.DNS.EnhancedMode == C.DNSFakeIP {
		tunprobe.BeginWithFakeRanges(cfg.DNS.FakeIPRange, cfg.DNS.FakeIPRange6)
	} else {
		tunprobe.Begin()
	}
	StartKeepalive()
	tunLock.Unlock()

	if oldListener != nil {
		_ = oldListener.Close()
	}

	options := LC.Tun{}
	if cfg != nil {
		options = cfg.General.Tun
	}
	log.Infoln("TUN 启动参数: device=%s stack=%s dnsHijack=%v mtu=%d", options.Device, options.Stack, options.DNSHijack, options.MTU)

	go func() {
		tun, err := tuncore.Start(dupFd, options)
		if err != nil {
			closeUnownedTUNFD(dupFd, err, unix.Close)
			log.Errorln("启动 TUN 失败: %v", err)
			tunLock.Lock()
			if tunGeneration == generation {
				StopKeepalive()
				tunStartupState = "failed:" + tunStartupFailureCode(err)
			}
			tunLock.Unlock()
			return
		}

		tunLock.Lock()
		if tunGeneration != generation {
			tunLock.Unlock()
			_ = tun.Close()
			log.Warnln("TUN 启动完成时已停止，释放 fd=%d", dupFd)
			return
		}
		tunListener = tun
		tunStartupState = "ready"
		state.CurrentState.TunIp = state.DefaultIpv4Address
		tunLock.Unlock()
		log.Infoln("TUN 隧道已启动，fd=%d", dupFd)
	}()
	return true
}

// StopTun：停止 TUN 隧道
func StopTun() {
	tunLock.Lock()
	tunGeneration++
	listener := tunListener
	tunListener = nil
	tunStartupState = "idle"
	tunprobe.Clear()
	StopKeepalive() // serialized with StartTUN so an old stop cannot kill new keepalive
	tunLock.Unlock()

	if listener != nil {
		_ = listener.Close()
		log.Infoln("TUN 隧道已停止")
	}
}

// GetVpnOptions：获取 VPN 选项（供 UI 配置系统 VPN）
func GetVpnOptions() string {
	mtu := 1400
	if cfg := getCurrentConfig(); cfg != nil && cfg.General.Tun.MTU > 0 {
		mtu = int(cfg.General.Tun.MTU)
	}
	options := map[string]any{
		"enable":      true,
		"ipv4Address": state.DefaultIpv4Address,
		"dnsServer":   state.GetDnsServerAddress(),
		"ipv6":        state.CurrentState.Ipv6,
		"mtu":         mtu,
		"routes":      []string{"0.0.0.0/0"},
	}
	data, _ := json.Marshal(options)
	return string(data)
}

// ---------------------------------------------------------------------------
// 数据查询
// ---------------------------------------------------------------------------

// handleGetProxies：获取代理列表（JSON，包含 proxy-providers 中的真实节点）
func handleGetProxies() string {
	// adapter.Proxy 自带 MarshalJSON，可完整输出代理组的 now/all、节点历史与能力信息。
	proxies, providers := tunnel.Proxies(), tunnel.Providers()
	ambiguous, scoped := proxyIdentitySnapshot(proxies, providers)
	payload := identityFields()
	payload["proxies"] = allProxiesWithProviders(proxies, providers)
	payload["mode"] = tunnel.Mode().String()
	payload["ambiguousProxyNames"] = ambiguous
	payload["scopedProxies"] = scoped
	data, _ := json.Marshal(payload)
	return string(data)
}

// handleAsyncTestDelay：延迟测试
func handleAsyncTestDelay(data string, fn func(string)) {
	var params TestDelayParams
	if err := json.Unmarshal([]byte(data), &params); err != nil {
		fn(detailedProbeResult(-1, "invalid", 0))
		return
	}
	proxy, reason := lookupProxyForGroup(tunnel.Proxies(), tunnel.Providers(), params.GroupName, params.ProxyName)
	if proxy == nil {
		fn(detailedProbeResult(-1, reason, 0))
		return
	}
	url := params.TestUrl
	if url == "" {
		url = "http://www.gstatic.com/generate_204"
	}
	// 参数边界：忽略非正值，最长 30s，避免不可达节点占住测速通道。
	timeout := time.Duration(params.Timeout) * time.Millisecond
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	if timeout > 30*time.Second {
		timeout = 30 * time.Second
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		start := time.Now()
		trace := new(probeTrace)
		delay, err := proxy.URLTest(trace.context(ctx), url, nil)
		fn(detailedProbeResult(int(delay), probeFailure(err), time.Since(start), trace.phase()))
	}()
}

// handleGetTraffic：获取实时流量
func handleGetTraffic(onlyProxy bool) string {
	up, down := statistic.DefaultManager.Now()
	data, _ := json.Marshal(map[string]int64{"up": up, "down": down})
	return string(data)
}

// handleGetTotalTraffic：获取总流量
func handleGetTotalTraffic(onlyProxy bool) string {
	up, down := statistic.DefaultManager.Total()
	data, _ := json.Marshal(map[string]int64{"up": up, "down": down})
	return string(data)
}

// handleResetTraffic：重置流量统计
func handleResetTraffic() {
	statistic.DefaultManager.ResetStatistic()
}

// handleGetConnections：获取连接列表
func handleGetConnections() string {
	snapshot := statistic.DefaultManager.Snapshot()
	data, _ := json.Marshal(snapshot)
	return string(data)
}

// handleCloseConnections：关闭全部连接
func handleCloseConnections() bool {
	statistic.DefaultManager.Range(func(c statistic.Tracker) bool {
		_ = c.Close()
		return true
	})
	return true
}

// handleCloseConnection：关闭指定连接
func handleCloseConnection(connectionId string) bool {
	if c := statistic.DefaultManager.Get(connectionId); c != nil {
		_ = c.Close()
	}
	return true
}

// ---------------------------------------------------------------------------
// 供应商（订阅）
// ---------------------------------------------------------------------------

// handleGetExternalProviders：获取全部外部代理供应商（已过滤内置 Compatible 并按名称排序）
func handleGetExternalProviders() string {
	result := collectExternalProviders(getExternalProvidersRaw())
	data, _ := json.Marshal(result)
	return string(data)
}

// handleUpdateExternalProvider：异步刷新指定外部供应商（成功返回空串，失败返回脱敏错误文本）。
// 刷新前后校验调用方身份，防止旧配置的刷新结果回写新配置状态。
func handleUpdateExternalProvider(name string, identity IdentityAssertion, fn func(string)) {
	go func() {
		fn(refreshExternalProviderWithIdentity(getExternalProvidersRaw, name, identity))
	}()
}

// Desktop compatibility uses the same sanitized provider update operation.
func handleUpdateProvider(name string, identity IdentityAssertion) error {
	if msg := refreshExternalProviderWithIdentity(getExternalProvidersRaw, name, identity); msg != "" {
		return fmt.Errorf("%s", msg)
	}
	return nil
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

const (
	maxRequestList = 1000
)

var (
	logCallbackLock sync.Mutex
	logSubscription <-chan log.Event
	logGeneration   uint64
	bufferedLogs    = newLogRing()

	// 环形缓冲区只保留轻量 TrackerInfo，不钉住已关闭连接的 C.Conn / TLS 缓冲。
	requestRing  [maxRequestList]*statistic.TrackerInfo
	requestHead  int
	requestCount int
	requestLock  sync.RWMutex
)

func init() {
	statistic.DefaultRequestNotify = func(tracker statistic.Tracker) {
		info := tracker.Info()
		if info == nil {
			return
		}
		if info.Metadata != nil && info.Metadata.Type == C.TUN {
			tcp := info.Metadata.NetWork == C.TCP
			tunprobe.Established(tcp, info.Metadata.DstPort)
		}
		requestLock.Lock()
		if requestCount < maxRequestList {
			requestRing[(requestHead+requestCount)%maxRequestList] = info
			requestCount++
		} else {
			requestRing[requestHead] = info
			requestHead = (requestHead + 1) % maxRequestList
		}
		requestLock.Unlock()
	}
}

func snapshotRequestInfos() []*statistic.TrackerInfo {
	requestLock.RLock()
	defer requestLock.RUnlock()
	if requestCount == 0 {
		return []*statistic.TrackerInfo{}
	}
	out := make([]*statistic.TrackerInfo, requestCount)
	for i := 0; i < requestCount; i++ {
		out[i] = requestRing[(requestHead+i)%maxRequestList]
	}
	return out
}

// Only sample the request list the app already maintains, limiting counts to
// the active diagnostic window and TUN flows, without retaining any new metadata.
func sampleTunPayload(since time.Time) (totals tunprobe.PayloadTotals) {
	requestLock.RLock()
	defer requestLock.RUnlock()
	for i := 0; i < requestCount; i++ {
		info := requestRing[(requestHead+i)%maxRequestList]
		if info == nil || info.Metadata == nil || info.Metadata.Type != C.TUN || info.Start.Before(since) {
			continue
		}
		u, d := info.UploadTotal.Load(), info.DownloadTotal.Load()
		var up, down uint64
		if u > 0 {
			up = uint64(u)
		}
		if d > 0 {
			down = uint64(d)
		}
		if info.Metadata.NetWork == C.TCP {
			totals.TCPUp += up
			totals.TCPDown += down
			leaf := info.Chain.Last()
			totals.TCPRoutes.Observe(leaf)
			totals.TCPDirectRules.Observe(leaf, len(info.Chain), info.Rule)
			if down > 0 {
				totals.TCPRoutesWithResponse.Observe(leaf)
			}
		} else {
			totals.UDPUp += up
			totals.UDPDown += down
		}
		totals.Samples++
	}
	return
}

// handleStartLog：订阅 mihomo 日志事件，只追加到原生有界环形缓冲。
// ArkTS 通过 drainLogs 在 JS 线程同步拉取；这里不跨线程创建或持有任何 napi_value。
func handleStartLog() {
	// 先订阅再切换当前代次，避免持有回调锁时进入日志源锁。
	sub := log.Subscribe()
	logCallbackLock.Lock()
	old := logSubscription
	logSubscription = sub
	logGeneration++
	generation := logGeneration
	bufferedLogs.clear()
	logCallbackLock.Unlock()

	if old != nil {
		log.UnSubscribe(old)
	}
	go func(events <-chan log.Event, generation uint64) {
		for event := range events {
			// 即使已被新订阅替换，也继续排空旧通道直到关闭，避免源侧阻塞或泄漏 worker。
			appendLogEvent(generation, event.LogLevel, event.Payload)
		}
	}(sub, generation)
	log.Infoln("日志订阅已启动（轮询）")
}

// appendLogEvent 在同一把锁下验证代次并追加，保证停止后的旧 worker 不能写入新缓冲。
func appendLogEvent(generation uint64, level log.LogLevel, payload string) {
	logCallbackLock.Lock()
	defer logCallbackLock.Unlock()
	if logSubscription == nil || logGeneration != generation {
		return
	}
	logObserver(level, payload)
}

// handleStopLog：取消订阅并清空缓冲；已启动的 worker 会排空旧通道后自行退出。
func handleStopLog() {
	logCallbackLock.Lock()
	sub := logSubscription
	logSubscription = nil
	logGeneration++
	bufferedLogs.clear()
	logCallbackLock.Unlock()

	if sub != nil {
		log.UnSubscribe(sub)
	}
}

// handleDrainLogs：取走一批待展示日志并编码为 JSON 数组。
func handleDrainLogs(maxItems, maxBytes int) string {
	return encodeLogBatch(bufferedLogs.drain(maxItems, maxBytes))
}

func handleGetRequestList() string {
	// 仅在 RLock 下拷贝轻量指针切片，Marshal 在锁外完成，避免阻塞新连接入队。
	snapshot := snapshotRequestInfos()
	data, _ := json.Marshal(snapshot)
	return string(data)
}

func handleClearRequestList() {
	requestLock.Lock()
	for i := 0; i < requestCount; i++ {
		requestRing[(requestHead+i)%maxRequestList] = nil
	}
	requestHead = 0
	requestCount = 0
	requestLock.Unlock()
}

// logObserver：把 mihomo 日志事件转成 App 可解析的 JSON 并写入轮询缓冲。
// 调用方必须持有 logCallbackLock。
func logObserver(level log.LogLevel, payload string) {
	bufferedLogs.push(encodeLogMessage(level.String(), payload))
}

// handleGetMemory：获取内存占用
func handleGetMemory(fn func(value string)) {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	fn(memoryResult(m.Alloc))
}

// 全局锁
var tunLock sync.Mutex

// 编译期引用 hub 包（启动 external controller 能力）
var _ = hub.WithExternalController
var _ = os.Getenv
