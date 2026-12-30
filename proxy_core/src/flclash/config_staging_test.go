package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
)

const (
	testStagingTokenA = "0123456789abcdef0123456789abcdef"
	testStagingTokenB = "fedcba9876543210fedcba9876543210"
	testStagingTokenC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testStagingTokenD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testStagingTokenE = "cccccccccccccccccccccccccccccccc"
)

func setupStagingTestHome(t *testing.T) (home, staging string) {
	t.Helper()
	resetRuntimeIdentityForTest(t)
	home = t.TempDir()
	oldHomeDir := homeDir
	oldHome := C.Path.HomeDir()
	oldConfig := C.Path.Config()
	oldHook := applyProfileConfigUpdateHook
	oldSelections := lastAppliedSelections
	homeDir = home
	C.SetHomeDir(home)
	C.SetConfig(filepath.Join(home, "config.yaml"))
	if err := prepareConfigStagingDir(home); err != nil {
		t.Fatalf("prepare config staging: %v", err)
	}
	staging = filepath.Join(home, ConfigStagingDirName)
	t.Cleanup(func() {
		homeDir = oldHomeDir
		C.SetHomeDir(oldHome)
		C.SetConfig(oldConfig)
		applyProfileConfigUpdateHook = oldHook
		lastAppliedSelections = oldSelections
	})
	return home, staging
}

func writeStagingFile(t *testing.T, staging, token string, content []byte) string {
	t.Helper()
	path := filepath.Join(staging, token+".json")
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatalf("write staging file: %v", err)
	}
	return path
}

func stagingValidateEnvelope(token string) []byte {
	return []byte(fmt.Sprintf(`{"contentStaging":%q,"profileId":"preview-profile","configVersion":"preview-v1"}`, token))
}

func stagingUpdateEnvelope(token string) []byte {
	return []byte(fmt.Sprintf(`{"configStaging":%q}`, token))
}

func decodeValidationResult(t *testing.T, raw string) map[string]any {
	t.Helper()
	var result map[string]any
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		t.Fatalf("validation result is not JSON: %q (%v)", raw, err)
	}
	return result
}

func assertPlainInvalidValidation(t *testing.T, raw string, wantSubstring string) {
	t.Helper()
	result := decodeValidationResult(t, raw)
	if result["status"] != "invalid" {
		t.Fatalf("want invalid, got %s", raw)
	}
	message, _ := result["error"].(string)
	if message == "" {
		t.Fatalf("invalid result missing error: %s", raw)
	}
	if result["errorKind"] != nil || result["transient"] != nil {
		t.Fatalf("staging/request error must be plain invalid, got %s", raw)
	}
	if wantSubstring != "" && !strings.Contains(message, wantSubstring) {
		t.Fatalf("error %q does not contain %q", message, wantSubstring)
	}
}

func assertNoSensitiveText(t *testing.T, raw string, secrets ...string) {
	t.Helper()
	for _, secret := range secrets {
		if secret != "" && strings.Contains(raw, secret) {
			t.Fatalf("result leaked sensitive text %q: %s", secret, raw)
		}
	}
}

func TestStagedValidateConfigIsolationAndCompatibility(t *testing.T) {
	home, staging := setupStagingTestHome(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0
	activeRuntimeIdentity.commit("active-profile", "active-v1", 5, "")

	tempRoot := t.TempDir()
	t.Setenv("TMPDIR", tempRoot)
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
		"rules:",
		"  - MATCH,DIRECT",
	}, "\n")
	const validJSON = `{"status":"valid"}`

	if got := handleValidateConfig([]byte(yamlConfig)); got != validJSON {
		t.Fatalf("raw YAML validation should stay valid, got %q", got)
	}
	legacyEnvelope, _ := json.Marshal(map[string]any{
		"content":       yamlConfig,
		"profileId":     "preview-profile",
		"configVersion": "preview-v1",
	})
	if got := handleValidateConfig(legacyEnvelope); got != validJSON {
		t.Fatalf("legacy content envelope validation should stay valid, got %q", got)
	}

	stagedPath := writeStagingFile(t, staging, testStagingTokenA, []byte(yamlConfig))
	if got := handleValidateConfig(stagingValidateEnvelope(testStagingTokenA)); got != validJSON {
		t.Fatalf("staged validation should be valid, got %q", got)
	}
	if data, err := os.ReadFile(stagedPath); err != nil || string(data) != yamlConfig {
		t.Fatalf("Go validation must only read staged file, got len=%d err=%v", len(data), err)
	}

	invalidYAML := "mixed-port: 7890\nproxies: [unterminated"
	writeStagingFile(t, staging, testStagingTokenB, []byte(invalidYAML))
	invalidRaw := handleValidateConfig(stagingValidateEnvelope(testStagingTokenB))
	assertPlainInvalidValidation(t, invalidRaw, "")

	// 暂存正文里的 JSON 信封形状必须按原始配置解析，不能二次解包；
	// content 为数字时若被递归解包会报参数错误，而原始 YAML 解析应忽略未知键。
	rawEnvelopeAsConfig := []byte(`{"content":123,"profileId":"nested","configVersion":"v1"}`)
	validationRoot, err := C.CreateProviderValidationRoot(home)
	if err != nil {
		t.Fatal(err)
	}
	_, directErr := config.ParseWithOptions(rawEnvelopeAsConfig, config.ParseOptions{
		ProviderNamespace: "non-recursive-probe",
		ProviderCacheRoot: validationRoot,
		Validation:        true,
	})
	if err := os.RemoveAll(validationRoot); err != nil {
		t.Fatal(err)
	}
	if directErr != nil {
		t.Fatalf("raw envelope-shaped YAML probe unexpectedly invalid: %v", directErr)
	}
	writeStagingFile(t, staging, testStagingTokenC, rawEnvelopeAsConfig)
	if got := handleValidateConfig(stagingValidateEnvelope(testStagingTokenC)); got != validJSON {
		t.Fatalf("staged body must not be recursively decoded as envelope, got %q", got)
	}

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
	entries, err := os.ReadDir(tempRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("validation left temporary files behind: %v", entries)
	}
	stagingEntries, err := os.ReadDir(staging)
	if err != nil {
		t.Fatal(err)
	}
	if len(stagingEntries) != 3 {
		t.Fatalf("validation must not write provider/cache files into config-staging: %v", stagingEntries)
	}
}

func TestStagedUpdateConfigAppliesWithinLimitAndRejectsInvalid(t *testing.T) {
	_, staging := setupStagingTestHome(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0
	activeRuntimeIdentity.commit("active-profile", "active-v1", 5, "")
	identityBefore := activeRuntimeIdentity.identityJSON()

	type applyCapture struct {
		calls          int
		profileID      string
		configVersion  string
		configRevision int64
		contentLen     int
		selected       map[string]string
		mixedPort      int
		failErr        error
	}
	capture := &applyCapture{}
	applyProfileConfigUpdateHook = func(rawConfig *config.RawConfig, selected map[string]string, profileID, configVersion string, configRevision int64, content []byte) error {
		capture.calls++
		capture.profileID = profileID
		capture.configVersion = configVersion
		capture.configRevision = configRevision
		capture.contentLen = len(content)
		capture.selected = selected
		capture.failErr = nil
		if rawConfig != nil {
			capture.mixedPort = rawConfig.MixedPort
		}
		if capture.failErr != nil {
			return capture.failErr
		}
		return nil
	}

	rawConfig := json.RawMessage(`{"mixed-port":7890,"mode":"rule","proxies":[],"rules":["MATCH,DIRECT"]}`)
	fullRequest, err := json.Marshal(GenerateConfigParams{
		ProfileId:      "staged-profile",
		Config:         rawConfig,
		Params:         ConfigExtendedParams{SelectedMap: map[string]string{"GLOBAL": "DIRECT"}},
		ConfigVersion:  "staged-v1",
		ConfigRevision: 42,
	})
	if err != nil {
		t.Fatal(err)
	}
	// 在完整请求内加入纯填充字段，使请求本体超过 1 MiB NAPI 参数上限而仍低于 72 MiB。
	var requestFields map[string]json.RawMessage
	if err := json.Unmarshal(fullRequest, &requestFields); err != nil {
		t.Fatal(err)
	}
	padding, _ := json.Marshal(strings.Repeat("p", MaxNativeArgBytes+256*1024))
	requestFields["padding"] = padding
	fullRequest, err = json.Marshal(requestFields)
	if err != nil {
		t.Fatal(err)
	}
	if len(fullRequest) <= MaxNativeArgBytes || !nativeArgTooLarge(fullRequest) {
		t.Fatalf("test request must exceed NAPI limit: %d", len(fullRequest))
	}
	envelope := stagingUpdateEnvelope(testStagingTokenA)
	if nativeArgTooLarge(envelope) {
		t.Fatalf("staging envelope unexpectedly exceeds NAPI limit: %d", len(envelope))
	}
	writeStagingFile(t, staging, testStagingTokenA, fullRequest)
	if got := handleUpdateConfig(envelope); got != "" {
		t.Fatalf("staged update should succeed, got %q", got)
	}
	if capture.calls != 1 || capture.profileID != "staged-profile" || capture.configVersion != "staged-v1" || capture.configRevision != 42 {
		t.Fatalf("apply hook got unexpected params: %+v", capture)
	}
	if capture.contentLen != len(rawConfig) || capture.mixedPort != 7890 || capture.selected["GLOBAL"] != "DIRECT" {
		t.Fatalf("apply hook got wrong config/content: %+v", capture)
	}
	if activeRuntimeIdentity.identityJSON() != identityBefore {
		t.Fatalf("handler must delegate identity commit to real apply path; state changed: %s", activeRuntimeIdentity.identityJSON())
	}

	// 未暂存的极小完整请求保持原有直连兼容。
	inlineRequest, _ := json.Marshal(GenerateConfigParams{
		ProfileId:      "inline-profile",
		Config:         rawConfig,
		ConfigVersion:  "inline-v1",
		ConfigRevision: 43,
	})
	if got := handleUpdateConfig(inlineRequest); got != "" || capture.calls != 2 || capture.profileID != "inline-profile" {
		t.Fatalf("inline update compatibility failed: result=%q capture=%+v", got, capture)
	}

	// 暂存信封只允许 configStaging 单字段。
	extraFieldEnvelope := []byte(fmt.Sprintf(`{"configStaging":%q,"profileId":"x"}`, testStagingTokenA))
	if got := handleUpdateConfig(extraFieldEnvelope); !strings.Contains(got, `"status":"invalid"`) || capture.calls != 2 {
		t.Fatalf("staging envelope with extra field must be rejected without apply: %q calls=%d", got, capture.calls)
	}
	if activeRuntimeIdentity.identityJSON() != identityBefore {
		t.Fatalf("rejected staging envelope changed identity: %s", activeRuntimeIdentity.identityJSON())
	}

	// 暂存正文自身若伪装成暂存信封也不能递归读取其它文件。
	writeStagingFile(t, staging, testStagingTokenB, stagingUpdateEnvelope(testStagingTokenA))
	if got := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenB)); !strings.Contains(got, `"status":"invalid"`) || capture.calls != 2 {
		t.Fatalf("nested staging envelope must not be followed recursively: %q calls=%d", got, capture.calls)
	}

	// 暂存内容不是完整合法请求、以及真实应用失败都必须返回 invalid 且不改身份。
	writeStagingFile(t, staging, testStagingTokenC, []byte("not-json"))
	if got := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenC)); !strings.Contains(got, `"status":"invalid"`) || capture.calls != 2 {
		t.Fatalf("invalid staged request must fail before apply: %q calls=%d", got, capture.calls)
	}
	applyProfileConfigUpdateHook = func(rawConfig *config.RawConfig, selected map[string]string, profileID, configVersion string, configRevision int64, content []byte) error {
		capture.calls++
		return errors.New("apply rejected")
	}
	writeStagingFile(t, staging, testStagingTokenD, inlineRequest)
	if got := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenD)); !strings.Contains(got, "apply rejected") || capture.calls != 3 {
		t.Fatalf("apply error must propagate: %q calls=%d", got, capture.calls)
	}
	if activeRuntimeIdentity.identityJSON() != identityBefore {
		t.Fatalf("failed staged update changed identity: %s", activeRuntimeIdentity.identityJSON())
	}
}

func TestConfigStagingRejectsMalformedTokensAndFiles(t *testing.T) {
	home, staging := setupStagingTestHome(t)
	activeRuntimeIdentity.clear()
	activeRuntimeIdentity.tokenSeq = 0
	activeRuntimeIdentity.commit("active-profile", "active-v1", 5, "")
	identityBefore := activeRuntimeIdentity.identityJSON()
	applyCalls := 0
	applyProfileConfigUpdateHook = func(rawConfig *config.RawConfig, selected map[string]string, profileID, configVersion string, configRevision int64, content []byte) error {
		applyCalls++
		return nil
	}

	validYAML := []byte("mixed-port: 7890\nmode: rule\nproxies: []\nrules:\n  - MATCH,DIRECT\n")
	validFullRequest, _ := json.Marshal(GenerateConfigParams{
		ProfileId: "should-not-apply",
		Config:    json.RawMessage(`{"mixed-port":7890,"mode":"rule","proxies":[],"rules":["MATCH,DIRECT"]}`),
	})

	// 同时提供 content 与 contentStaging 必须拒绝，即使两者各自都有效。
	writeStagingFile(t, staging, testStagingTokenA, validYAML)
	bothFields := []byte(fmt.Sprintf(`{"content":%q,"contentStaging":%q,"profileId":"p"}`, string(validYAML), testStagingTokenA))
	assertPlainInvalidValidation(t, handleValidateConfig(bothFields), "同时")
	bothFieldsNullContent := []byte(fmt.Sprintf(`{"content":null,"contentStaging":%q}`, testStagingTokenA))
	assertPlainInvalidValidation(t, handleValidateConfig(bothFieldsNullContent), "同时")

	invalidTokens := []string{
		"",
		"..",
		"../" + strings.Repeat("a", 29),
		strings.ToUpper(testStagingTokenA),
		strings.Repeat("a", 31),
		strings.Repeat("a", 33),
		strings.Repeat("g", 32),
		strings.Repeat("a", 16) + "/" + strings.Repeat("a", 15),
		strings.Repeat("a", 16) + "\\" + strings.Repeat("a", 15),
		strings.Repeat("a", 30) + "..",
	}
	for _, token := range invalidTokens {
		validateRaw := handleValidateConfig(stagingValidateEnvelope(token))
		assertPlainInvalidValidation(t, validateRaw, "token")
		updateRaw := handleUpdateConfig(stagingUpdateEnvelope(token))
		if !strings.Contains(updateRaw, `"status":"invalid"`) {
			t.Fatalf("update must reject invalid token %q, got %q", token, updateRaw)
		}
	}
	// 非字符串 token 字段必须是 plain invalid。
	assertPlainInvalidValidation(t, handleValidateConfig([]byte(`{"contentStaging":123}`)), "格式")
	if got := handleUpdateConfig([]byte(`{"configStaging":null}`)); !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject non-string token, got %q", got)
	}

	// 文件不存在（合法 token）。
	missingToken := strings.Repeat("1", 32)
	assertPlainInvalidValidation(t, handleValidateConfig(stagingValidateEnvelope(missingToken)), "不存在")
	if got := handleUpdateConfig(stagingUpdateEnvelope(missingToken)); !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject missing staging file, got %q", got)
	}

	// 符号链接指向外部文件必须拒绝且不能修改目标。
	externalDir := t.TempDir()
	externalValid := filepath.Join(externalDir, "external-secret.yaml")
	if err := os.WriteFile(externalValid, validYAML, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(externalValid, filepath.Join(staging, testStagingTokenB+".json")); err != nil {
		t.Fatal(err)
	}
	validateSymlink := handleValidateConfig(stagingValidateEnvelope(testStagingTokenB))
	assertPlainInvalidValidation(t, validateSymlink, "普通文件")
	updateSymlink := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenB))
	if !strings.Contains(updateSymlink, `"status":"invalid"`) {
		t.Fatalf("update must reject symlink staging file, got %q", updateSymlink)
	}
	if data, err := os.ReadFile(externalValid); err != nil || string(data) != string(validYAML) {
		t.Fatalf("symlink target was modified: %q err=%v", data, err)
	}

	// 目录、空文件、FIFO/设备等非普通文件必须拒绝。
	if err := os.Mkdir(filepath.Join(staging, testStagingTokenC+".json"), 0o700); err != nil {
		t.Fatal(err)
	}
	validateDir := handleValidateConfig(stagingValidateEnvelope(testStagingTokenC))
	assertPlainInvalidValidation(t, validateDir, "普通文件")
	if got := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenC)); !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject directory staging path, got %q", got)
	}

	emptyToken := strings.Repeat("2", 32)
	writeStagingFile(t, staging, emptyToken, []byte{})
	assertPlainInvalidValidation(t, handleValidateConfig(stagingValidateEnvelope(emptyToken)), "为空")
	if got := handleUpdateConfig(stagingUpdateEnvelope(emptyToken)); !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject empty staging file, got %q", got)
	}

	// 32 MiB / 72 MiB 上限用稀疏文件测试，避免分配大内存；拒绝位置在 Lstat 大小检查。
	tooLargeValidateToken := strings.Repeat("3", 32)
	validateBig := filepath.Join(staging, tooLargeValidateToken+".json")
	f, err := os.OpenFile(validateBig, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxConfigStagingValidateBytes + 1); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	validateBigResult := handleValidateConfig(stagingValidateEnvelope(tooLargeValidateToken))
	assertPlainInvalidValidation(t, validateBigResult, "过大")

	tooLargeUpdateToken := strings.Repeat("4", 32)
	updateBig := filepath.Join(staging, tooLargeUpdateToken+".json")
	f, err = os.OpenFile(updateBig, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxConfigStagingUpdateBytes + 1); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	if got := handleUpdateConfig(stagingUpdateEnvelope(tooLargeUpdateToken)); !strings.Contains(got, "过大") || !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject >72MiB staging file, got %q", got)
	}
	// 同一 72MiB 文件也超过 32MiB 校验上限，不能当作有效 YAML 读取。
	assertPlainInvalidValidation(t, handleValidateConfig(stagingValidateEnvelope(tooLargeUpdateToken)), "过大")

	// 错误信息不得泄露 home/外部路径或暂存正文内容。
	allErrors := strings.Join([]string{
		validateSymlink, updateSymlink, validateDir, validateBigResult, validateBigResult,
	}, "\n")
	assertNoSensitiveText(t, allErrors, home, externalDir, externalValid, string(validYAML), "mixed-port")

	// config-staging 目录本身是符号链接、或 homeDir 本身是符号链接时必须拒绝。
	externalStaging := filepath.Join(externalDir, "fake-staging")
	if err := os.Mkdir(externalStaging, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(externalStaging, testStagingTokenD+".json"), validYAML, 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkHome := t.TempDir()
	if err := os.Symlink(externalStaging, filepath.Join(symlinkHome, ConfigStagingDirName)); err != nil {
		t.Fatal(err)
	}
	homeDir = symlinkHome
	assertPlainInvalidValidation(t, handleValidateConfig(stagingValidateEnvelope(testStagingTokenD)), "目录不可用")
	if got := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenD)); !strings.Contains(got, "目录不可用") || !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject symlink config-staging dir, got %q", got)
	}
	if err := prepareConfigStagingDir(symlinkHome); err == nil {
		t.Fatal("prepare must reject symlink config-staging directory")
	}
	if data, err := os.ReadFile(filepath.Join(externalStaging, testStagingTokenD+".json")); err != nil || string(data) != string(validYAML) {
		t.Fatalf("external staging target was modified: %q err=%v", data, err)
	}

	// homeDir 自身为符号链接也不接受（避免解析根逃逸）。
	linkedHomeParent := t.TempDir()
	linkedHome := filepath.Join(linkedHomeParent, "home-link")
	if err := os.Symlink(home, linkedHome); err != nil {
		t.Fatal(err)
	}
	homeDir = linkedHome
	assertPlainInvalidValidation(t, handleValidateConfig(stagingValidateEnvelope(testStagingTokenA)), "目录不可用")
	if got := handleUpdateConfig(stagingUpdateEnvelope(testStagingTokenA)); !strings.Contains(got, "目录不可用") || !strings.Contains(got, `"status":"invalid"`) {
		t.Fatalf("update must reject symlink homeDir, got %q", got)
	}
	if err := prepareConfigStagingDir(linkedHome); err == nil {
		t.Fatal("prepare must reject symlink homeDir")
	}

	if applyCalls != 0 {
		t.Fatalf("no rejected staging request may reach apply hook, calls=%d", applyCalls)
	}
	if activeRuntimeIdentity.identityJSON() != identityBefore {
		t.Fatalf("rejected staging requests changed identity: %s", activeRuntimeIdentity.identityJSON())
	}
	_ = validFullRequest
}

func TestConfigStagingErrorClassification(t *testing.T) {
	if isProviderUnavailableError(errors.New("rpc_not_connected")) {
		t.Fatal("rpc_not_connected must not be classified as provider_unavailable")
	}
	if isProviderUnavailableError(errors.New("host unavailable")) {
		t.Fatal("host unavailable must not be classified as provider_unavailable")
	}
	if isProviderUnavailableError(errors.New("宿主不可用")) {
		t.Fatal("宿主不可用 must not be classified as provider_unavailable")
	}
	if !isProviderUnavailableError(errors.New("dial tcp: connection refused")) {
		t.Fatal("real network refusal should remain provider_unavailable")
	}
	result := validateConfigErrorResult(newConfigStagingError("配置暂存文件不存在"))
	assertPlainInvalidValidation(t, result, "不存在")
}

func TestPrepareConfigStagingDirCleanupScope(t *testing.T) {
	home, staging := setupStagingTestHome(t)
	externalDir := t.TempDir()
	externalTarget := filepath.Join(externalDir, "outside.yaml")
	if err := os.WriteFile(externalTarget, []byte("OUTSIDE-SENTINEL"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 应清理的两个严格 token 普通文件。
	removedA := writeStagingFile(t, staging, testStagingTokenA, []byte("stale-a"))
	removedB := writeStagingFile(t, staging, strings.Repeat("9", 32), []byte("stale-b"))
	// 严格 token 名但为符号链接：不跟随、不删除。
	symlinkToken := filepath.Join(staging, testStagingTokenB+".json")
	if err := os.Symlink(externalTarget, symlinkToken); err != nil {
		t.Fatal(err)
	}
	// 严格 token 名但为目录（内部另有文件）：不递归、不删除。
	dirToken := filepath.Join(staging, testStagingTokenC+".json")
	if err := os.Mkdir(dirToken, 0o700); err != nil {
		t.Fatal(err)
	}
	dirTokenChild := filepath.Join(dirToken, "child")
	if err := os.WriteFile(dirTokenChild, []byte("CHILD-SENTINEL"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 非本机制命名的文件/符号链接全部保留。
	keepPaths := map[string]string{
		filepath.Join(staging, "keep.json"):                     "KEEP-1",
		filepath.Join(staging, "README.txt"):                    "KEEP-2",
		filepath.Join(staging, strings.Repeat("a", 31)+".json"): "KEEP-3",
		filepath.Join(staging, strings.Repeat("a", 33)+".json"): "KEEP-4",
		filepath.Join(staging, testStagingTokenA+".yaml"):       "KEEP-6",
		filepath.Join(staging, "legacy-file-provider.json"):     "KEEP-7",
	}
	// 大小写不匹配不是机制文件名；在大小写敏感文件系统上也不能被清理。
	if isConfigStagingFileName(strings.ToUpper(testStagingTokenA) + ".json") {
		t.Fatal("uppercase token filename must not be treated as mechanism file")
	}
	if isConfigStagingFileName("A" + testStagingTokenA[1:] + ".json") {
		t.Fatal("mixed-case token filename must not be treated as mechanism file")
	}
	for path, content := range keepPaths {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	providerCache := filepath.Join(home, C.ProviderCacheDirName)
	if err := os.MkdirAll(providerCache, 0o755); err != nil {
		t.Fatal(err)
	}
	oldCacheFile := filepath.Join(providerCache, "legacy-cache.yaml")
	if err := os.WriteFile(oldCacheFile, []byte("OLD-CACHE"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := prepareConfigStagingDir(home); err != nil {
		t.Fatalf("prepare cleanup failed: %v", err)
	}
	for _, path := range []string{removedA, removedB} {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Fatalf("strict token regular file should be cleaned: %s err=%v", path, err)
		}
	}
	if info, err := os.Lstat(symlinkToken); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("token-named symlink must be left untouched: info=%v err=%v", info, err)
	}
	if data, err := os.ReadFile(externalTarget); err != nil || string(data) != "OUTSIDE-SENTINEL" {
		t.Fatalf("external symlink target changed: %q err=%v", data, err)
	}
	if info, err := os.Lstat(dirToken); err != nil || !info.IsDir() {
		t.Fatalf("token-named directory must be left untouched: info=%v err=%v", info, err)
	}
	if data, err := os.ReadFile(dirTokenChild); err != nil || string(data) != "CHILD-SENTINEL" {
		t.Fatalf("cleanup recursed into token-named directory: %q err=%v", data, err)
	}
	for path, want := range keepPaths {
		got, err := os.ReadFile(path)
		if err != nil || string(got) != want {
			t.Fatalf("cleanup removed/changed non-mechanism file %s: got %q err=%v", path, got, err)
		}
	}
	if got, err := os.ReadFile(oldCacheFile); err != nil || string(got) != "OLD-CACHE" {
		t.Fatalf("cleanup touched old provider-cache file: %q err=%v", got, err)
	}
	// 清理不得将目录本身替换为符号链接。
	if info, err := os.Lstat(staging); err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		t.Fatalf("staging directory changed unexpectedly: info=%v err=%v", info, err)
	}
}
