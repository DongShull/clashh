// config_update.go：UpdateConfig 输入解码、暂存信封与配置应用入口（宿主与 OHOS 共用）。
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/netip"

	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
)

// ConfigExtendedParams：配置增强参数（来自 UI）。
type ConfigExtendedParams struct {
	IsPatch      bool              `json:"is-patch"`
	IsCompatible bool              `json:"is-compatible"`
	SelectedMap  map[string]string `json:"selected-map"`
	TestURL      *string           `json:"test-url"`
	OverrideDns  bool              `json:"override-dns"`
}

// GenerateConfigParams：生成配置参数（UpdateConfig 完整请求）。
type GenerateConfigParams struct {
	ProfileId      string               `json:"profile-id"`
	Config         json.RawMessage      `json:"config"`
	Params         ConfigExtendedParams `json:"params"`
	ConfigVersion  string               `json:"config-version,omitempty"`
	ConfigRevision int64                `json:"config-revision,omitempty"`
}

// applyProfileConfigUpdateHook 由 OHOS 构建的 common.go init 绑定到真实
// applyProfileConfigUpdate；宿主测试可注入桩来校验分发参数与失败传播。
var applyProfileConfigUpdateHook = func(rawConfig *config.RawConfig, selected map[string]string, profileID, configVersion string, configRevision int64, content []byte) error {
	return errors.New("配置应用器不可用")
}

// decodeUpdateConfigInput 识别极小暂存信封 {configStaging:"<32hex>"}，
// 读取暂存文件中的完整 UpdateConfigRequest JSON。信封只允许该唯一字段；
// 暂存正文直接作为完整请求解析，绝不递归识别为暂存信封。
func decodeUpdateConfigInput(data []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return data, nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil || fields == nil {
		return data, nil
	}
	rawStaging, ok := fields["configStaging"]
	if !ok {
		return data, nil
	}
	if len(fields) != 1 {
		return nil, newConfigStagingError("配置暂存请求只允许 configStaging 字段")
	}
	token, err := decodeConfigStagingToken(rawStaging)
	if err != nil {
		return nil, err
	}
	staged, err := readConfigStagingFile(token, MaxConfigStagingUpdateBytes)
	if err != nil {
		return nil, err
	}
	return staged, nil
}

// handleUpdateConfig：更新配置并重载内核。自身负责解析暂存信封，便于单测直接覆盖。
func handleUpdateConfig(bytes []byte) string {
	payload, err := decodeUpdateConfigInput(bytes)
	if err != nil {
		return updateConfigResult(err)
	}
	if int64(len(payload)) > MaxConfigStagingUpdateBytes {
		return updateConfigResult(newConfigStagingError("配置请求过大"))
	}
	var params GenerateConfigParams
	if err := json.Unmarshal(payload, &params); err != nil {
		return updateConfigResult(err)
	}
	raw, err := decodeRuntimeRawConfig(params.Config)
	if err != nil {
		return updateConfigResult(err)
	}
	sanitizeRuntimeRawConfig(&raw)

	// Apply this profile's explicit choices independently of the optional global cache.
	// 配置身份仅在成功应用后签发；失败保留旧身份与旧配置。
	if err := applyProfileConfigUpdateHook(&raw, params.Params.SelectedMap, params.ProfileId,
		params.ConfigVersion, params.ConfigRevision, params.Config); err != nil {
		return updateConfigResult(err)
	}
	return updateConfigResult(nil)
}

// sanitizeRuntimeRawConfig：订阅/调用方不能决定宿主机的监听面。
// ArkTS loadProfile 已做同样清洗；这里是无条件兜底，避免其他 RPC 入口绕过。
func sanitizeRuntimeRawConfig(raw *config.RawConfig) {
	raw.AllowLan = false
	raw.BindAddress = "127.0.0.1"
	// 显式空列表会让入站过滤器拒绝所有来源（包括本机回环），nil 则回退内核默认值。
	// 宿主永远只监听回环，这里显式仅允许回环，既不继承订阅名单也不放开 LAN。
	raw.LanAllowedIPs = []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("::1/128")}
	raw.LanDisAllowedIPs = nil
	raw.Port = 0
	raw.SocksPort = 0
	raw.RedirPort = 0
	raw.TProxyPort = 0
	if raw.MixedPort < 1024 || raw.MixedPort > 65535 {
		raw.MixedPort = 7890
	}
	raw.Listeners = nil
	raw.Tunnels = nil
	raw.ShadowSocksConfig = ""
	raw.VmessConfig = ""
	raw.TuicServer = config.RawTuicServer{}
	raw.Authentication = nil
	raw.SkipAuthPrefixes = nil
	// TUN 的 53 端口由内核在进程内劫持；这里不再额外开 DNS 监听端口。
	raw.DNS.Listen = ""
	raw.Tun.Enable = true
	raw.Tun.AutoRoute = false
	raw.Tun.AutoDetectInterface = false
	raw.Tun.Stack = C.TunGvisor
	raw.Tun.DNSHijack = []string{"any:53", "tcp://any:53"}
}
