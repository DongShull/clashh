//go:build ohos && cgo

// common.go：公共工具函数
package main

import (
	"clashh/core/state"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/metacubex/mihomo/component/geodata"
	"github.com/metacubex/mihomo/component/mmdb"
	"github.com/metacubex/mihomo/component/resolver"
	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/hub/executor"
	"github.com/metacubex/mihomo/log"
	"github.com/metacubex/mihomo/tunnel"
)

// GetHomeDir：获取应用数据目录
func GetHomeDir() string {
	return homeDir
}

// readFile：读取文件
func readFile(path string) ([]byte, error) {
	return os.ReadFile(path)
}

// getProfilePath：获取配置文件的路径
func getProfilePath(id string) string {
	return filepath.Join(homeDir, "profiles", id+".yaml")
}

// getRawConfigWithId：读取指定配置的 RawConfig
func getRawConfigWithId(id string) *config.RawConfig {
	path := getProfilePath(id)
	bytes, err := readFile(path)
	if err != nil {
		log.Errorln("读取配置失败: %v", err)
		return nil
	}
	raw, err := config.UnmarshalRawConfig(bytes)
	if err != nil {
		log.Errorln("解析配置失败: %v", err)
		return nil
	}
	return raw
}

// getExternalProvidersRaw：获取全部外部供应商
func getExternalProvidersRaw() map[string]P.ProxyProvider {
	return tunnel.Providers()
}

// toExternalProvider：转换为对外供应商结构
func toExternalProvider(p P.ProxyProvider) (*ExternalProvider, error) {
	return toExternalProviderInfo(p), nil
}

// 配置与生命周期状态：
//   - currentConfig 是“期望配置”，StartListener 据此重建代理监听器；
//   - lastAppliedRaw 保存最近一次成功下发的原始配置，DNS 变更时无需重读磁盘；
//   - lastAppliedSelections 保存已生效的显式选择和等待动态节点恢复的手动选择。
//   - configLock 保护 currentConfig，applyLock 串行化配置/选择/DNS 应用。
var (
	configLock           sync.RWMutex
	currentConfig        *config.Config
	lastAppliedRaw       *config.RawConfig
	lastAppliedProfileID string
)

// getCurrentConfig：返回当前期望配置（可能为 nil）
func getCurrentConfig() *config.Config {
	configLock.RLock()
	defer configLock.RUnlock()
	return currentConfig
}

// runtimeSafeConfig：生成传给 executor 的副本。
// 运行中保留真实 Inbound，避免重建 TUN；离线清空。调用方在 runLock 下应用并对账监听器。
func runtimeSafeConfig(cfg *config.Config) *config.Config {
	effective := *cfg
	general := *cfg.General
	if coreIsRunning() {
		general.Inbound = executor.GetGeneral().Inbound
		effective.Listeners = cfg.Listeners
	} else {
		general.Inbound = config.Inbound{}
		effective.Listeners = nil
	}
	effective.General = &general
	return &effective
}

// Protected by applyLock. Online updates replace the inode. Rebuild matchers
// on the next config load without interrupting the active tunnel on download.
var geoFiles = make(map[string]os.FileInfo)

func refreshGeoCaches() {
	for name, reset := range map[string]func(){
		"GeoIP.dat":    geodata.ClearGeoIPCache,
		"GeoSite.dat":  geodata.ClearGeoSiteCache,
		"geoip.metadb": mmdb.ReloadIP,
		"ASN.mmdb":     mmdb.ReloadASN,
	} {
		info, err := os.Stat(filepath.Join(homeDir, name))
		if err != nil {
			continue
		}
		if old := geoFiles[name]; old != nil && !os.SameFile(old, info) {
			reset()
		}
		geoFiles[name] = info
	}
}

// DNS/selection callers serialize via applyLock so a reload cannot clobber
// the proxy choice or accidentally replay another profile's app-composed config.
func applyConfigLocked(rawConfig *config.RawConfig, selected map[string]string, customDNS string, profileID string) error {

	if homeDir == "" {
		return fmt.Errorf("内核尚未初始化")
	}
	// 确保 homeDir 存在
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		return err
	}

	refreshGeoCaches()
	cfg, err := config.ParseRawConfigWithOptions(runtimeProfileWithDNS(*rawConfig, customDNS), config.ParseOptions{
		ProviderNamespace: profileID,
	})
	if err != nil {
		return err
	}
	// Resolve and validate GLOBAL before the executor commits anything. A
	// global config with neither a saved valid choice nor an inheritable node
	// must fail explicitly instead of activating mihomo's DIRECT fallback.
	prepared, err := prepareRuntimeSelections(cfg.Proxies, selected, cfg.General.Mode)
	if err != nil {
		return err
	}

	runLock.Lock()
	defer runLock.Unlock()
	configLock.Lock()
	currentConfig = cfg
	configLock.Unlock()

	defaultBandwidthManager.Cancel("")
	defaultAI.cancelAll()
	executor.ApplyConfig(runtimeSafeConfig(cfg), true) // Apply the optional legacy cache first.
	// Re-apply after the legacy cache so a stale or cross-profile cached
	// GLOBAL value cannot override the validated manual/inherited route.
	lastAppliedSelections = applyExplicitSelections(cfg.Proxies, prepared)
	lastAppliedRaw = rawConfig
	lastAppliedProfileID = profileID

	// 在同一 runLock 下统一对账代理监听器（不碰 TUN）。
	if coreIsRunning() {
		updateListenersLocked(false)
	}
	return nil
}

// applyProfileConfigUpdate 串行完成解析应用、配置身份签发与状态写入；
// 失败时不会更新 activeRuntimeIdentity，也不会改写 CurrentProfileName。
func applyProfileConfigUpdate(rawConfig *config.RawConfig, selected map[string]string, profileID, configVersion string, configRevision int64, content []byte) error {
	applyLock.Lock()
	defer applyLock.Unlock()
	if err := applyConfigLocked(rawConfig, selected, state.CurrentState.SystemDns, profileID); err != nil {
		return err
	}
	activeRuntimeIdentity.commit(profileID, configVersion, configRevision, contentVersionHash(content))
	if profileID != "" {
		state.CurrentState.CurrentProfileName = profileID
	}
	return nil
}

// loadProfileConfig 从 profiles/<id>.yaml 加载配置；成功后按文件内容 hash 更新版本并签发新 token。
func loadProfileConfig(profileID string) error {
	if !validNativeID(profileID) {
		return fmt.Errorf("配置 id 无效")
	}
	path := getProfilePath(profileID)
	bytes, err := readFile(path)
	if err != nil {
		log.Errorln("读取配置失败: %v", err)
		return fmt.Errorf("配置不存在")
	}
	raw, err := config.UnmarshalRawConfig(bytes)
	if err != nil {
		log.Errorln("解析配置失败: %v", err)
		return fmt.Errorf("解析配置失败: %w", err)
	}
	applyLock.Lock()
	defer applyLock.Unlock()
	if err := applyConfigLocked(raw, nil, state.CurrentState.SystemDns, profileID); err != nil {
		return err
	}
	activeRuntimeIdentity.commit(profileID, "", 0, contentVersionHash(bytes))
	state.CurrentState.CurrentProfileName = profileID
	return nil
}

// updateSystemDns：显式更新上游 DNS。
// 语义：记录 SystemDns；仅在值变化且已加载配置时重载当前配置；始终清缓存，
// 避免 App 每次 updateConfig 后的重复全量 apply（性能审计目标）。
func updateSystemDns(dnsList string) error {
	applyLock.Lock()
	defer applyLock.Unlock()
	trimmed := strings.TrimSpace(dnsList)
	if trimmed != state.CurrentState.SystemDns {
		if lastAppliedRaw != nil {
			if err := applyConfigLocked(lastAppliedRaw, lastAppliedSelections, trimmed, lastAppliedProfileID); err != nil {
				return err
			}
		}
		state.CurrentState.SystemDns = trimmed
	}

	resolver.ClearCache()
	resolver.ResetConnection()
	return nil
}

// isInit：内核是否已初始化
var isInit = false

// initHomeDir：初始化 homeDir
func initHomeDir(path string) {
	homeDir = path
	_ = os.MkdirAll(homeDir, 0o755)
	_ = os.MkdirAll(filepath.Join(homeDir, "profiles"), 0o755)
	_ = os.MkdirAll(filepath.Join(homeDir, "geo"), 0o755)
	providerCache := filepath.Join(homeDir, C.ProviderCacheDirName)
	if info, err := os.Lstat(providerCache); os.IsNotExist(err) {
		_ = os.Mkdir(providerCache, 0o755)
	} else if err == nil && info.Mode()&os.ModeSymlink == 0 && info.IsDir() {
		// 已存在的真实目录直接复用；符号链接留给写入层 fail-closed 拒绝。
	}
	if err := prepareConfigStagingDir(homeDir); err != nil {
		log.Warnln("初始化配置暂存目录失败: %v", err)
	}
	C.SetHomeDir(homeDir)
	C.SetConfig(filepath.Join(homeDir, "config.yaml"))
}

func init() {
	// 暂存信封入口在无平台标签文件中，由这里绑定真实 OHOS 配置应用函数。
	applyProfileConfigUpdateHook = applyProfileConfigUpdate
}
