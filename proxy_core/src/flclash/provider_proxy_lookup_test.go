package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/outbound"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

type stubProxyProvider struct {
	P.ProxyProvider
	name        string
	proxies     []C.Proxy
	vehicleType P.VehicleType
	rawJSON     string
	updateErr   error
	updated     int
}

func (s *stubProxyProvider) Name() string               { return s.name }
func (s *stubProxyProvider) Proxies() []C.Proxy         { return s.proxies }
func (s *stubProxyProvider) Type() P.ProviderType       { return P.Proxy }
func (s *stubProxyProvider) VehicleType() P.VehicleType { return s.vehicleType }
func (s *stubProxyProvider) Update() error {
	s.updated++
	return s.updateErr
}
func (s *stubProxyProvider) MarshalJSON() ([]byte, error) {
	if s.rawJSON == "" {
		return []byte(`{}`), nil
	}
	return []byte(s.rawJSON), nil
}

func TestLookupAndMergeProviderProxies(t *testing.T) {
	topDirect := adapter.NewProxy(outbound.NewDirect())
	providerNode := adapter.NewProxy(outbound.NewReject())
	// 验证 provider 节点不会覆盖顶层同名项，且独有节点能被查到并合并。
	namedTop := map[string]C.Proxy{
		"DIRECT": topDirect,
	}
	providers := map[string]P.ProxyProvider{
		"sub": &stubProxyProvider{
			name:        "sub",
			vehicleType: P.HTTP,
			proxies:     []C.Proxy{providerNode},
		},
	}

	if got := lookupProxy(namedTop, providers, "REJECT"); got != providerNode {
		t.Fatalf("lookupProxy(REJECT) = %v, want provider node", got)
	}
	if got := lookupProxy(namedTop, providers, "DIRECT"); got != topDirect {
		t.Fatalf("lookupProxy(DIRECT) = %v, want top-level proxy", got)
	}
	if got := lookupProxy(namedTop, providers, "MISSING"); got != nil {
		t.Fatalf("lookupProxy(MISSING) = %v, want nil", got)
	}

	merged := allProxiesWithProviders(namedTop, providers)
	if merged["DIRECT"] != topDirect {
		t.Fatalf("merged[DIRECT] was unexpectedly replaced")
	}
	if merged["REJECT"] != providerNode {
		t.Fatalf("merged[REJECT] missing provider node")
	}
}

func TestCollectExternalProvidersFiltersCompatibleAndExtractsMeta(t *testing.T) {
	node := adapter.NewProxy(outbound.NewDirect())
	providers := map[string]P.ProxyProvider{
		"default": &stubProxyProvider{
			name:        "default",
			vehicleType: P.Compatible,
			proxies:     []C.Proxy{node},
		},
		"beta": &stubProxyProvider{
			name:        "beta",
			vehicleType: P.File,
			proxies:     []C.Proxy{node},
			rawJSON:     `{"updatedAt":"2026-12-28T08:00:00Z"}`,
		},
		"alpha": &stubProxyProvider{
			name:        "alpha",
			vehicleType: P.HTTP,
			proxies:     []C.Proxy{node},
			rawJSON:     `{"updatedAt":"2026-12-28T09:30:00Z","subscriptionInfo":{"Upload":1024,"Download":2048,"Total":10240,"Expire":1800000000}}`,
		},
	}

	got := collectExternalProviders(providers)
	if len(got) != 2 {
		t.Fatalf("len(collectExternalProviders) = %d, want 2", len(got))
	}
	if got[0].Name != "alpha" || got[1].Name != "beta" {
		t.Fatalf("providers not sorted by name: %q, %q", got[0].Name, got[1].Name)
	}
	if got[0].VehicleType != "HTTP" || got[0].UpdatedAt != "2026-12-28T09:30:00Z" {
		t.Fatalf("unexpected alpha meta: %+v", got[0])
	}
	if got[0].SubscriptionInfo == nil ||
		got[0].SubscriptionInfo.Upload != 1024 ||
		got[0].SubscriptionInfo.Download != 2048 ||
		got[0].SubscriptionInfo.Total != 10240 ||
		got[0].SubscriptionInfo.Expire != 1800000000 {
		t.Fatalf("unexpected alpha subscriptionInfo: %+v", got[0].SubscriptionInfo)
	}
	if got[1].VehicleType != "File" || got[1].SubscriptionInfo != nil {
		t.Fatalf("unexpected beta meta: %+v", got[1])
	}

	raw, err := json.Marshal(got)
	if err != nil || !strings.Contains(string(raw), `"subscriptionInfo"`) {
		t.Fatalf("marshal failed or missing subscriptionInfo: %s, err=%v", string(raw), err)
	}
}

func TestUpdateExternalProviderAndErrorSanitization(t *testing.T) {
	okProvider := &stubProxyProvider{
		name:        "airport",
		vehicleType: P.HTTP,
	}
	failProvider := &stubProxyProvider{
		name:        "broken",
		vehicleType: P.HTTP,
		updateErr:   errors.New(`Get "https://secret.example.com/sub?token=abc123": dial tcp: i/o timeout`),
	}
	builtin := &stubProxyProvider{
		name:        "default",
		vehicleType: P.Compatible,
	}
	providers := map[string]P.ProxyProvider{
		"airport": okProvider,
		"broken":  failProvider,
		"default": builtin,
	}

	if msg := refreshExternalProvider(providers, "airport"); msg != "" {
		t.Fatalf("refreshExternalProvider(airport) = %q, want empty", msg)
	}
	if okProvider.updated != 1 {
		t.Fatalf("okProvider.updated = %d, want 1", okProvider.updated)
	}
	if msg := refreshExternalProvider(providers, "default"); msg != "provider not found" {
		t.Fatalf("refreshExternalProvider(default) = %q, want provider not found", msg)
	}
	if msg := refreshExternalProvider(providers, ""); msg != "provider name required" {
		t.Fatalf("refreshExternalProvider(empty) = %q, want provider name required", msg)
	}
	errMsg := refreshExternalProvider(providers, "broken")
	if strings.Contains(errMsg, "secret.example.com") || strings.Contains(errMsg, "abc123") {
		t.Fatalf("refreshExternalProvider leaked secret URL: %q", errMsg)
	}
	if !strings.Contains(errMsg, "<redacted-url>") || !strings.Contains(errMsg, "i/o timeout") {
		t.Fatalf("unexpected sanitized error: %q", errMsg)
	}
}

func TestDuplicateNodeNameAcrossProvidersIsDeterministic(t *testing.T) {
	nodeA := adapter.NewProxy(outbound.NewReject())
	nodeB := adapter.NewProxy(outbound.NewReject())
	if nodeA == nodeB {
		t.Fatalf("expected distinct proxy instances")
	}
	providers := map[string]P.ProxyProvider{
		"provider-b": &stubProxyProvider{
			name:        "provider-b",
			vehicleType: P.File,
			proxies:     []C.Proxy{nodeB},
		},
		"provider-a": &stubProxyProvider{
			name:        "provider-a",
			vehicleType: P.File,
			proxies:     []C.Proxy{nodeA},
		},
	}

	for i := 0; i < 1000; i++ {
		merged := allProxiesWithProviders(map[string]C.Proxy{}, providers)
		lookedUp := lookupProxy(map[string]C.Proxy{}, providers, "REJECT")
		if merged["REJECT"] != nodeA {
			t.Fatalf("iter %d: allProxiesWithProviders selected wrong endpoint", i)
		}
		if lookedUp != merged["REJECT"] {
			t.Fatalf("iter %d: lookupProxy endpoint diverged from allProxiesWithProviders", i)
		}
	}
}
