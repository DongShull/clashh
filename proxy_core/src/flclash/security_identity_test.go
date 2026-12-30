// security_identity_test.go：宿主可运行的 P1-1/P1-2/P2-2 身份、切换与验证隔离测试。
package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/component/resource"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

type recordingSelector struct {
	calls    int
	selected string
	err      error
}

func (r *recordingSelector) Set(name string) error {
	r.calls++
	if r.err != nil {
		return r.err
	}
	r.selected = name
	return nil
}

func (r *recordingSelector) ForceSet(name string) { r.selected = name }

func resetRuntimeIdentityForTest(t *testing.T) {
	t.Helper()
	old := activeRuntimeIdentity.snapshot()
	oldSeq := activeRuntimeIdentity.tokenSeq
	t.Cleanup(func() {
		activeRuntimeIdentity.mu.Lock()
		activeRuntimeIdentity.current = old
		activeRuntimeIdentity.tokenSeq = oldSeq
		activeRuntimeIdentity.mu.Unlock()
	})
}

func TestRuntimeIdentityCommitValidateAndClear(t *testing.T) {
	resetRuntimeIdentityForTest(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0

	if err := activeRuntimeIdentity.validate("", "", "", 0); err == nil || !strings.Contains(err.Error(), ConfigIdentityMismatchMarker) {
		t.Fatalf("validation with empty identity must fail with marker, got %v", err)
	}
	id1 := activeRuntimeIdentity.commit("profile-a", "v1", 3, "fallback")
	if id1.RuntimeToken != "1" || id1.ConfigRevision != 3 || id1.ConfigVersion != "v1" || id1.ProfileID != "profile-a" {
		t.Fatalf("unexpected first identity: %+v", id1)
	}
	if err := activeRuntimeIdentity.validate("1", "profile-a", "v1", 3); err != nil {
		t.Fatalf("current identity should validate: %v", err)
	}
	if err := activeRuntimeIdentity.validate("1", "profile-b", "v1", 3); err == nil || !strings.Contains(err.Error(), ConfigIdentityMismatchMarker) {
		t.Fatalf("profile mismatch must fail, got %v", err)
	}
	if err := activeRuntimeIdentity.validate("1", "profile-a", "v2", 3); err == nil {
		t.Fatal("config version mismatch must fail")
	}
	if err := activeRuntimeIdentity.validate("1", "profile-a", "v1", 4); err == nil {
		t.Fatal("config revision mismatch must fail")
	}
	if err := activeRuntimeIdentity.validate("", "profile-a", "v1", 3); err == nil {
		t.Fatal("missing runtime token must fail")
	}

	id2 := activeRuntimeIdentity.commit("profile-b", "", 0, contentVersionHash([]byte("content")))
	if id2.RuntimeToken != "2" || id2.ConfigRevision != 4 || id2.ConfigVersion != contentVersionHash([]byte("content")) {
		t.Fatalf("unexpected second identity: %+v", id2)
	}
	if err := activeRuntimeIdentity.validate("1", "profile-a", "v1", 3); err == nil || !strings.Contains(err.Error(), ConfigIdentityMismatchMarker) {
		t.Fatalf("old token after commit must fail, got %v", err)
	}
	parsed := activeRuntimeIdentity.identityJSON()
	var decoded map[string]any
	if err := json.Unmarshal([]byte(parsed), &decoded); err != nil {
		t.Fatalf("identity JSON invalid: %v", err)
	}
	if decoded["status"] != "ok" || decoded["profileId"] != "profile-b" || decoded["runtimeToken"] != "2" || decoded["configRevision"] != float64(4) {
		t.Fatalf("unexpected identity JSON: %s", parsed)
	}

	activeRuntimeIdentity.clear()
	if err := activeRuntimeIdentity.validate("2", "", "", 0); err == nil || !strings.Contains(err.Error(), ConfigIdentityMismatchMarker) {
		t.Fatalf("cleared identity must reject old token, got %v", err)
	}
	id3 := activeRuntimeIdentity.commit("profile-c", "", 0, "")
	if id3.RuntimeToken != "3" {
		t.Fatalf("token sequence must not be reused after clear: %+v", id3)
	}
}

func TestDecodeIdentityAssertionObjectAndString(t *testing.T) {
	obj := map[string]any{
		"profileId": "p1", "configVersion": "v1", "configRevision": 7, "runtimeToken": "9",
	}
	for _, raw := range []any{obj, "{\"profile-id\":\"p1\",\"config-version\":\"v1\",\"config-revision\":\"7\",\"runtime-token\":\"9\"}"} {
		assertion, err := decodeIdentityValue(raw)
		if err != nil {
			t.Fatalf("decodeIdentityValue(%#v): %v", raw, err)
		}
		if assertion.ProfileID != "p1" || assertion.ConfigVersion != "v1" || assertion.ConfigRevision != 7 || assertion.RuntimeToken != "9" {
			t.Fatalf("unexpected assertion: %+v", assertion)
		}
	}
}

func TestChangeProxyRejectsStaleIdentityWithoutSideEffects(t *testing.T) {
	resetRuntimeIdentityForTest(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0
	activeRuntimeIdentity.commit("profile-a", "v1", 1, "")

	sel := &recordingSelector{}
	oldResolve := changeProxyResolveGroup
	oldPersist := persistSelectedProxy
	resolveCalls := 0
	persistCalls := 0
	changeProxyResolveGroup = func(group string) (outboundgroup.SelectAble, error) {
		resolveCalls++
		return sel, nil
	}
	persistSelectedProxy = func(group, proxy string) { persistCalls++ }
	t.Cleanup(func() {
		changeProxyResolveGroup = oldResolve
		persistSelectedProxy = oldPersist
		lastAppliedSelections = nil
	})

	lastAppliedSelections = map[string]string{"old-group": "old-node"}
	call := func(payload map[string]any) string {
		data, _ := json.Marshal(payload)
		var result string
		handleChangeProxy(string(data), func(v string) { result = v })
		return result
	}
	base := map[string]any{
		"group-name": "g", "proxy-name": "nodeB",
		"profile-id": "profile-a", "config-version": "v1", "config-revision": 1,
	}

	// 缺少 token
	missing := map[string]any{"group-name": "g", "proxy-name": "nodeB"}
	if got := call(missing); !strings.Contains(got, ConfigIdentityMismatchMarker) {
		t.Fatalf("missing token must fail with marker, got %q", got)
	}
	// 旧 token
	stale := cloneMap(base)
	stale["runtime-token"] = "old-token"
	if got := call(stale); !strings.Contains(got, ConfigIdentityMismatchMarker) {
		t.Fatalf("stale token must fail with marker, got %q", got)
	}
	// token 正确但 profile/version/revision 不匹配
	for key, value := range map[string]any{"profile-id": "profile-b", "config-version": "v2", "config-revision": 2} {
		bad := cloneMap(base)
		bad["runtime-token"] = "1"
		bad[key] = value
		if got := call(bad); !strings.Contains(got, ConfigIdentityMismatchMarker) {
			t.Fatalf("mismatched %s must fail with marker, got %q", key, got)
		}
	}
	if resolveCalls != 0 || sel.calls != 0 || persistCalls != 0 {
		t.Fatalf("stale changeProxy touched selector/cache hooks: resolve=%d set=%d persist=%d", resolveCalls, sel.calls, persistCalls)
	}
	if lastAppliedSelections["g"] != "" || lastAppliedSelections["old-group"] != "old-node" {
		t.Fatalf("stale changeProxy mutated lastAppliedSelections: %#v", lastAppliedSelections)
	}

	good := cloneMap(base)
	good["runtime-token"] = "1"
	if got := call(good); got != "" {
		t.Fatalf("valid identity changeProxy must succeed with empty result, got %q", got)
	}
	if sel.calls != 1 || sel.selected != "nodeB" || lastAppliedSelections["g"] != "nodeB" || persistCalls != 1 {
		t.Fatalf("valid changeProxy did not commit: set=%d selected=%q selections=%#v persist=%d", sel.calls, sel.selected, lastAppliedSelections, persistCalls)
	}

	// 配置切换后旧 token 立即被拒绝，不覆盖刚提交的选择。
	activeRuntimeIdentity.commit("profile-a", "v2", 2, "")
	sel2 := &recordingSelector{}
	changeProxyResolveGroup = func(string) (outboundgroup.SelectAble, error) { return sel2, nil }
	staleAgain := cloneMap(good)
	if got := call(staleAgain); !strings.Contains(got, ConfigIdentityMismatchMarker) {
		t.Fatalf("old token after switch must fail with marker, got %q", got)
	}
	if sel2.calls != 0 || lastAppliedSelections["g"] != "nodeB" || persistCalls != 1 {
		t.Fatalf("old token after switch had side effects: set=%d selections=%#v persist=%d", sel2.calls, lastAppliedSelections, persistCalls)
	}
}

func cloneMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func TestValidateConfigResponseShapesAndIsolation(t *testing.T) {
	resetRuntimeIdentityForTest(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0
	activeRuntimeIdentity.commit("active-profile", "active-v1", 5, "")

	tmpBase := t.TempDir()
	t.Setenv("TMPDIR", tmpBase)
	home := t.TempDir()
	oldHomeDir := homeDir
	oldHome := C.Path.HomeDir()
	oldConfig := C.Path.Config()
	homeDir = home
	C.SetHomeDir(home)
	C.SetConfig(filepath.Join(home, "config.yaml"))
	t.Cleanup(func() {
		homeDir = oldHomeDir
		C.SetHomeDir(oldHome)
		C.SetConfig(oldConfig)
	})

	protected := map[string]string{
		filepath.Join(home, "profiles", "index.json"): "INDEX-SENTINEL",
		filepath.Join(home, "config.yaml"):            "CONFIG-SENTINEL",
		filepath.Join(home, "cache.db"):               "CACHE-SENTINEL",
	}
	cacheRoot := filepath.Join(home, C.ProviderCacheDirName)
	activeCache, err := C.BuildProviderCachePath(cacheRoot, C.ProviderCacheKindProxy, "active-profile", "airport", "http://127.0.0.1:9/active")
	if err != nil {
		t.Fatal(err)
	}
	protected[activeCache] = "ACTIVE-PROVIDER-CACHE-SENTINEL"
	for path, value := range protected {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	lastAppliedSelections = map[string]string{"GLOBAL": "nodeA"}
	defer func() { lastAppliedSelections = nil }()
	identityBefore := activeRuntimeIdentity.identityJSON()

	yamlConfig := strings.Join([]string{
		"mixed-port: 7890",
		"mode: rule",
		"proxies:",
		"  - name: nodeA",
		"    type: socks5",
		"    server: 127.0.0.1",
		"    port: 1080",
		"proxy-providers:",
		"  airport:",
		"    type: http",
		"    url: http://127.0.0.1:9/should-not-be-fetched",
		"    path: profiles/index.json",
		"    interval: 3600",
		"rule-providers:",
		"  rules:",
		"    type: http",
		"    behavior: classical",
		"    format: yaml",
		"    url: http://127.0.0.1:9/should-not-be-fetched",
		"    path: config.yaml",
		"    interval: 3600",
		"dns:",
		"  enable: true",
		"  enhanced-mode: fake-ip",
		"  fake-ip-range: 198.18.0.1/16",
		"  fake-ip-filter:",
		"    - \"*.lan\"",
		"rules:",
		"  - GEOIP,CN,DIRECT",
		"  - GEOSITE,cn,DIRECT",
		"  - MATCH,DIRECT",
	}, "\n")
	validJSON := "{\"status\":\"valid\"}"

	raw := handleValidateConfig([]byte(yamlConfig))
	if raw != validJSON {
		t.Fatalf("raw YAML validation should be valid, got %q", raw)
	}
	envelopeBytes, _ := json.Marshal(map[string]any{
		"content":       yamlConfig,
		"profileId":     "preview-profile",
		"configVersion": "preview-v1",
	})
	enveloped := handleValidateConfig(envelopeBytes)
	if enveloped != validJSON {
		t.Fatalf("enveloped validation should be valid, got %q", enveloped)
	}

	inv := handleValidateConfig([]byte("mixed-port: 7890\nproxies: [unterminated"))
	var invalidObj map[string]any
	if err := json.Unmarshal([]byte(inv), &invalidObj); err != nil {
		t.Fatalf("invalid result not JSON: %q (%v)", inv, err)
	}
	if invalidObj["status"] != "invalid" || invalidObj["error"] == "" || invalidObj["errorKind"] != nil {
		t.Fatalf("structural failure must be plain invalid without provider_unavailable, got %s", inv)
	}

	// 验证过程中不得改变活动身份、选择、home/provider-cache/业务文件，也不得留下临时目录或联网下载文件。
	if activeRuntimeIdentity.identityJSON() != identityBefore {
		t.Fatalf("validation changed runtime identity: %s -> %s", identityBefore, activeRuntimeIdentity.identityJSON())
	}
	if lastAppliedSelections["GLOBAL"] != "nodeA" || len(lastAppliedSelections) != 1 {
		t.Fatalf("validation changed selections: %#v", lastAppliedSelections)
	}
	if C.Path.ProviderCacheNamespace() != "" {
		t.Fatalf("validation leaked provider namespace: %q", C.Path.ProviderCacheNamespace())
	}
	for path, want := range protected {
		got, err := os.ReadFile(path)
		if err != nil || string(got) != want {
			t.Fatalf("validation modified protected file %s: got %q err=%v", path, got, err)
		}
	}
	entries, err := os.ReadDir(tmpBase)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("validation left temporary files behind: %v", entries)
	}
}

func TestProviderCacheCleanupPrimitives(t *testing.T) {
	resetRuntimeIdentityForTest(t)
	home := t.TempDir()
	oldHomeDir := homeDir
	homeDir = home
	t.Cleanup(func() { homeDir = oldHomeDir })
	root := filepath.Join(home, C.ProviderCacheDirName)
	makeCache := func(kind, ns, name, url string) string {
		path, err := C.BuildProviderCachePath(root, kind, ns, name, url)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(ns+"-"+name), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	p1a := makeCache(C.ProviderCacheKindProxy, "profile-a", "airport", "http://example.invalid/a")
	p1b := makeCache(C.ProviderCacheKindRule, "profile-a", "rules", "http://example.invalid/r")
	p2 := makeCache(C.ProviderCacheKindProxy, "profile-b", "airport", "http://example.invalid/a")
	legacy := makeCache(C.ProviderCacheKindProxy, "", "airport", "http://example.invalid/a")

	if err := cleanupProviderCacheProvider("profile-a", C.ProviderCacheKindProxy, "airport"); err != nil {
		t.Fatalf("cleanup provider: %v", err)
	}
	if _, err := os.Stat(p1a); !os.IsNotExist(err) {
		t.Fatalf("profile-a proxy cache should be removed: %v", err)
	}
	if _, err := os.Stat(p1b); err != nil {
		t.Fatalf("profile-a rule cache must remain: %v", err)
	}
	if err := cleanupProviderCacheProfile("profile-a"); err != nil {
		t.Fatalf("cleanup profile: %v", err)
	}
	if _, err := os.Stat(filepath.Dir(p1b)); !os.IsNotExist(err) {
		t.Fatalf("profile-a rule cache should be removed: %v", err)
	}
	for _, remain := range []string{p2, legacy} {
		if _, err := os.Stat(remain); err != nil {
			t.Fatalf("cleanup touched unrelated cache %s: %v", remain, err)
		}
	}
	if err := cleanupProviderCacheProfile(""); err == nil {
		t.Fatal("cleanup of empty/legacy namespace must be refused")
	}
	if err := cleanupProviderCacheProfile("../profile-b"); err == nil {
		t.Fatal("cleanup of traversal namespace must be refused")
	}
	if _, err := os.Stat(p2); err != nil {
		t.Fatal("invalid cleanup removed profile-b cache")
	}
}

type guardedStubProvider struct {
	P.ProxyProvider
	name         string
	updateCalls  int
	guardedCalls int
	commitSwitch bool
	err          error
}

func (p *guardedStubProvider) Name() string               { return p.name }
func (p *guardedStubProvider) VehicleType() P.VehicleType { return P.HTTP }
func (p *guardedStubProvider) Update() error {
	p.updateCalls++
	return p.err
}
func (p *guardedStubProvider) UpdateGuarded(guard func() bool) error {
	p.guardedCalls++
	if !guard() {
		return resource.ErrUpdateSuperseded
	}
	if p.commitSwitch {
		activeRuntimeIdentity.commit("profile-b", "v2", 2, "")
	}
	if !guard() {
		return resource.ErrUpdateSuperseded
	}
	return p.err
}

func TestProviderRefreshRequiresCurrentIdentityBeforeAndAfter(t *testing.T) {
	resetRuntimeIdentityForTest(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0
	id := activeRuntimeIdentity.commit("profile-a", "v1", 1, "")
	provider := &guardedStubProvider{name: "airport"}
	getProviders := func() map[string]P.ProxyProvider { return map[string]P.ProxyProvider{"airport": provider} }
	current := IdentityAssertion{ProfileID: "profile-a", ConfigVersion: "v1", ConfigRevision: 1, RuntimeToken: id.RuntimeToken}

	if msg := refreshExternalProviderWithIdentity(getProviders, "airport", IdentityAssertion{RuntimeToken: "stale"}); !strings.Contains(msg, ConfigIdentityMismatchMarker) {
		t.Fatalf("stale token must be rejected before refresh, got %q", msg)
	}
	if provider.guardedCalls != 0 || provider.updateCalls != 0 {
		t.Fatalf("stale token still refreshed provider: guarded=%d update=%d", provider.guardedCalls, provider.updateCalls)
	}
	if msg := refreshExternalProviderWithIdentity(getProviders, "airport", current); msg != "" {
		t.Fatalf("current identity refresh should succeed, got %q", msg)
	}
	if provider.guardedCalls != 1 {
		t.Fatalf("expected guarded update, got %d", provider.guardedCalls)
	}

	// 刷新期间切换配置：守卫失败且返回身份不一致，不能当成功。
	committed2 := activeRuntimeIdentity.commit("profile-a", "v2", 2, "")
	current2 := IdentityAssertion{ProfileID: "profile-a", ConfigVersion: "v2", ConfigRevision: 2, RuntimeToken: committed2.RuntimeToken}
	beforeSwitch := activeRuntimeIdentity.snapshot()
	provider2 := &guardedStubProvider{name: "airport", commitSwitch: true}
	if msg := refreshExternalProviderWithIdentity(func() map[string]P.ProxyProvider { return map[string]P.ProxyProvider{"airport": provider2} }, "airport", current2); !strings.Contains(msg, ConfigIdentityMismatchMarker) {
		t.Fatalf("switch during refresh must return mismatch, got %q", msg)
	}
	afterSwitch := activeRuntimeIdentity.snapshot()
	if provider2.guardedCalls != 1 || afterSwitch.ProfileID != "profile-b" || afterSwitch.RuntimeToken == beforeSwitch.RuntimeToken {
		t.Fatalf("switch-during-refresh test did not execute as expected: %+v", afterSwitch)
	}
	// 旧身份在切换后再次被拒绝。
	if msg := refreshExternalProviderWithIdentity(getProviders, "airport", current); !strings.Contains(msg, ConfigIdentityMismatchMarker) {
		t.Fatalf("old identity after switch must fail, got %q", msg)
	}
	if msg := refreshExternalProviderWithIdentity(getProviders, "airport", IdentityAssertion{RuntimeToken: afterSwitch.RuntimeToken, ProfileID: "profile-a"}); !strings.Contains(msg, ConfigIdentityMismatchMarker) {
		t.Fatalf("profile mismatch must fail, got %q", msg)
	}
	provider3 := &guardedStubProvider{name: "airport"}
	if msg := refreshExternalProviderWithIdentity(func() map[string]P.ProxyProvider { return map[string]P.ProxyProvider{"airport": provider3} }, "airport", IdentityAssertion{RuntimeToken: afterSwitch.RuntimeToken}); msg != "" || provider3.guardedCalls != 1 {
		t.Fatalf("current token refresh should succeed: msg=%q calls=%d", msg, provider3.guardedCalls)
	}
}

var _ = errors.Is
