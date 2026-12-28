package main

import (
	"encoding/json"
	"regexp"
	"sort"
	"strings"

	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

// ExternalProvider：外部供应商（proxy-providers）对外结构
type ExternalProvider struct {
	Name             string            `json:"name"`
	Type             string            `json:"type"`
	Proxies          []string          `json:"proxies"`
	VehicleType      string            `json:"vehicleType"`
	UpdatedAt        string            `json:"updatedAt"`
	SubscriptionInfo *SubscriptionInfo `json:"subscriptionInfo,omitempty"`
}

// SubscriptionInfo：供应商订阅用量信息
type SubscriptionInfo struct {
	Upload   int64 `json:"upload"`
	Download int64 `json:"download"`
	Total    int64 `json:"total"`
	Expire   int64 `json:"expire"`
}

// ExternalProviders：供应商列表（按名称排序）
type ExternalProviders []ExternalProvider

func (a ExternalProviders) Len() int           { return len(a) }
func (a ExternalProviders) Less(i, j int) bool { return a[i].Name < a[j].Name }
func (a ExternalProviders) Swap(i, j int)      { a[i], a[j] = a[j], a[i] }

var providerURLPattern = regexp.MustCompile(`https?://[^\s"'<>]+`)

// sortedProviderNames：按名称字典序返回全部非空供应商键，避免 Go map 遍历顺序随机
// 导致 allProxiesWithProviders 与 lookupProxy 在多供应商同名节点下选到不同端点。
func sortedProviderNames(providers map[string]P.ProxyProvider) []string {
	names := make([]string, 0, len(providers))
	for name, provider := range providers {
		if provider != nil {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}

// allProxiesWithProviders：合并顶层 proxies 与全部 proxy-providers 中的真实节点，
// 确保前端 /proxies 能拿到外部供应商节点的协议类型与延迟历史，且不覆盖同名代理组。
func allProxiesWithProviders(proxies map[string]C.Proxy, providers map[string]P.ProxyProvider) map[string]C.Proxy {
	merged := make(map[string]C.Proxy, len(proxies))
	for name, proxy := range proxies {
		merged[name] = proxy
	}
	for _, providerName := range sortedProviderNames(providers) {
		provider := providers[providerName]
		for _, proxy := range provider.Proxies() {
			if proxy == nil {
				continue
			}
			name := proxy.Name()
			if _, exists := merged[name]; !exists {
				merged[name] = proxy
			}
		}
	}
	return merged
}

// groupWithProviders：mihomo 代理组（Selector/URLTest/Fallback/LoadBalance）均实现此接口，
// 用于在测速时按用户实际选中的代理组定位其绑定的供应商端点。
type groupWithProviders interface {
	Providers() []P.ProxyProvider
}

func sameProxyEndpoint(a, b C.Proxy) bool {
	if a == b {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return a.Adapter() == b.Adapter() && a.Addr() == b.Addr() && a.Type() == b.Type()
}

// lookupProxyForGroup：优先按代理组所属供应商解析节点，避免不同供应商的同名节点串组测速；
// 未指定代理组时，若同名节点在多个外部供应商中存在不同端点，返回 "ambiguous" 而非误测另一端点。
func lookupProxyForGroup(proxies map[string]C.Proxy, providers map[string]P.ProxyProvider, groupName string, proxyName string) (C.Proxy, string) {
	if proxyName == "" {
		return nil, "missing"
	}
	if groupName != "" {
		if group := proxies[groupName]; group != nil {
			if gp, ok := group.Adapter().(groupWithProviders); ok {
				var matched C.Proxy
				for _, provider := range gp.Providers() {
					if provider == nil {
						continue
					}
					for _, proxy := range provider.Proxies() {
						if proxy == nil || proxy.Name() != proxyName {
							continue
						}
						if matched == nil {
							matched = proxy
						} else if !sameProxyEndpoint(matched, proxy) {
							return nil, "ambiguous"
						}
					}
				}
				if matched != nil {
					return matched, ""
				}
			}
		}
		if proxy := proxies[proxyName]; proxy != nil {
			return proxy, ""
		}
		return nil, "missing"
	}

	if proxy := proxies[proxyName]; proxy != nil {
		return proxy, ""
	}
	var matched C.Proxy
	for _, providerName := range sortedProviderNames(providers) {
		provider := providers[providerName]
		if provider.VehicleType() == P.Compatible {
			continue
		}
		for _, proxy := range provider.Proxies() {
			if proxy == nil || proxy.Name() != proxyName {
				continue
			}
			if matched == nil {
				matched = proxy
			} else if !sameProxyEndpoint(matched, proxy) {
				return nil, "ambiguous"
			}
		}
	}
	if matched != nil {
		return matched, ""
	}
	return nil, "missing"
}

// lookupProxy：先按名称查顶层 proxies，再按确定性顺序查全部 proxy-providers 中的真实节点，
// 确保与 allProxiesWithProviders 对同名节点命中完全一致的端点。
func lookupProxy(proxies map[string]C.Proxy, providers map[string]P.ProxyProvider, name string) C.Proxy {
	if proxy := proxies[name]; proxy != nil {
		return proxy
	}
	for _, providerName := range sortedProviderNames(providers) {
		provider := providers[providerName]
		for _, proxy := range provider.Proxies() {
			if proxy != nil && proxy.Name() == name {
				return proxy
			}
		}
	}
	return nil
}

// providerWireMeta：从 mihomo provider.MarshalJSON() 中提取 UpdatedAt 与 SubscriptionInfo。
type providerWireMeta struct {
	UpdatedAt        string          `json:"updatedAt"`
	SubscriptionInfo json.RawMessage `json:"subscriptionInfo"`
}

type providerWireSubInfo struct {
	UploadCap   *int64 `json:"Upload"`
	DownloadCap *int64 `json:"Download"`
	TotalCap    *int64 `json:"Total"`
	ExpireCap   *int64 `json:"Expire"`
	Upload      *int64 `json:"upload"`
	Download    *int64 `json:"download"`
	Total       *int64 `json:"total"`
	Expire      *int64 `json:"expire"`
}

func pickInt64(primary, fallback *int64) int64 {
	if primary != nil {
		return *primary
	}
	if fallback != nil {
		return *fallback
	}
	return 0
}

func parseProviderMeta(p P.ProxyProvider) (string, *SubscriptionInfo) {
	marshaler, ok := p.(json.Marshaler)
	if !ok {
		return "", nil
	}
	raw, err := marshaler.MarshalJSON()
	if err != nil || len(raw) == 0 {
		return "", nil
	}
	var meta providerWireMeta
	if err := json.Unmarshal(raw, &meta); err != nil {
		return "", nil
	}
	var subInfo *SubscriptionInfo
	if len(meta.SubscriptionInfo) > 0 && string(meta.SubscriptionInfo) != "null" {
		var wire providerWireSubInfo
		if err := json.Unmarshal(meta.SubscriptionInfo, &wire); err == nil {
			info := &SubscriptionInfo{
				Upload:   pickInt64(wire.Upload, wire.UploadCap),
				Download: pickInt64(wire.Download, wire.DownloadCap),
				Total:    pickInt64(wire.Total, wire.TotalCap),
				Expire:   pickInt64(wire.Expire, wire.ExpireCap),
			}
			if info.Upload > 0 || info.Download > 0 || info.Total > 0 || info.Expire > 0 {
				subInfo = info
			}
		}
	}
	return strings.TrimSpace(meta.UpdatedAt), subInfo
}

// toExternalProviderInfo：将 ProxyProvider 转为对外 JSON 结构，提取 updatedAt 与 subscriptionInfo。
func toExternalProviderInfo(p P.ProxyProvider) *ExternalProvider {
	proxies := make([]string, 0, len(p.Proxies()))
	for _, proxy := range p.Proxies() {
		if proxy != nil {
			proxies = append(proxies, proxy.Name())
		}
	}

	providerType := "proxy"
	if p.Type() == P.Rule {
		providerType = "rule"
	}

	vehicleType := ""
	switch p.VehicleType() {
	case P.File:
		vehicleType = "File"
	case P.HTTP:
		vehicleType = "HTTP"
	case P.Compatible:
		vehicleType = "Compatible"
	case P.Inline:
		vehicleType = "Inline"
	}

	updatedAt, subInfo := parseProviderMeta(p)
	return &ExternalProvider{
		Name:             p.Name(),
		Proxies:          proxies,
		Type:             providerType,
		VehicleType:      vehicleType,
		UpdatedAt:        updatedAt,
		SubscriptionInfo: subInfo,
	}
}

// collectExternalProviders：过滤内置 Compatible 虚拟供应商（如 default），并按名称稳定排序。
func collectExternalProviders(providers map[string]P.ProxyProvider) []*ExternalProvider {
	result := make([]*ExternalProvider, 0, len(providers))
	for _, p := range providers {
		if p == nil || p.VehicleType() == P.Compatible {
			continue
		}
		result = append(result, toExternalProviderInfo(p))
	}
	sort.Slice(result, func(i, j int) bool {
		return result[i].Name < result[j].Name
	})
	return result
}

// sanitizeProviderError：移除错误文本中的订阅链接与查询参数，防止凭据/token 经 RPC 或日志泄露。
func sanitizeProviderError(err error) string {
	if err == nil {
		return ""
	}
	msg := strings.TrimSpace(providerURLPattern.ReplaceAllString(err.Error(), "<redacted-url>"))
	if msg == "" {
		return "provider update failed"
	}
	return msg
}

// refreshExternalProvider：查找并刷新指定的外部代理供应商。成功返回空串，失败返回脱敏错误文本。
func refreshExternalProvider(providers map[string]P.ProxyProvider, name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "provider name required"
	}
	p := providers[trimmed]
	if p == nil || p.VehicleType() == P.Compatible {
		return "provider not found"
	}
	if err := p.Update(); err != nil {
		return sanitizeProviderError(err)
	}
	return ""
}
