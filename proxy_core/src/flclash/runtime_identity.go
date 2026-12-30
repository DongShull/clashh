// runtime_identity.go：配置身份与运行 token（纯逻辑，宿主与 OHOS 共用）。
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
)

// ConfigIdentityMismatchMarker 供 ArkTS/RPC 判定“请求基于已切换的旧配置”。
const ConfigIdentityMismatchMarker = "CONFIG_IDENTITY_MISMATCH"

// RuntimeIdentity 描述 Go 内核当前实际生效的配置身份。
type RuntimeIdentity struct {
	Status         string `json:"status,omitempty"`
	ProfileID      string `json:"profileId"`
	ConfigVersion  string `json:"configVersion"`
	ConfigRevision int64  `json:"configRevision"`
	RuntimeToken   string `json:"runtimeToken"`
}

// IdentityAssertion 是调用方随写操作提交的身份声明（RPC 使用 camelCase）。
type IdentityAssertion struct {
	ProfileID      string
	ConfigVersion  string
	ConfigRevision int64
	RuntimeToken   string
}

// UnmarshalJSON 兼容 JSON 对象与数字/数字字符串形式的 revision；
// 同时接受 camelCase 与 kebab-case 字段，方便 RPC/NAPI 共用。
func (a *IdentityAssertion) UnmarshalJSON(data []byte) error {
	if a == nil {
		return errors.New("nil identity assertion")
	}
	trimmed := strings.TrimSpace(string(data))
	if strings.HasPrefix(trimmed, "\"") {
		var inner string
		if err := json.Unmarshal(data, &inner); err != nil {
			return err
		}
		return a.UnmarshalJSON([]byte(inner))
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	stringField := func(keys ...string) (string, error) {
		for _, key := range keys {
			raw, ok := fields[key]
			if !ok || string(raw) == "null" {
				continue
			}
			var value string
			if err := json.Unmarshal(raw, &value); err != nil {
				return "", fmt.Errorf("invalid %s", key)
			}
			return value, nil
		}
		return "", nil
	}
	var err error
	if a.ProfileID, err = stringField("profileId", "profile-id"); err != nil {
		return err
	}
	if a.ConfigVersion, err = stringField("configVersion", "config-version"); err != nil {
		return err
	}
	if a.RuntimeToken, err = stringField("runtimeToken", "runtime-token"); err != nil {
		return err
	}
	for _, key := range []string{"configRevision", "config-revision"} {
		raw, ok := fields[key]
		if !ok || string(raw) == "null" {
			continue
		}
		if err := json.Unmarshal(raw, &a.ConfigRevision); err == nil {
			break
		}
		var asString string
		if err := json.Unmarshal(raw, &asString); err != nil {
			return fmt.Errorf("invalid %s", key)
		}
		if strings.TrimSpace(asString) == "" {
			break
		}
		rev, err := strconv.ParseInt(strings.TrimSpace(asString), 10, 64)
		if err != nil {
			return fmt.Errorf("invalid %s", key)
		}
		a.ConfigRevision = rev
		break
	}
	return nil
}

type runtimeIdentityManager struct {
	mu       sync.RWMutex
	current  RuntimeIdentity
	tokenSeq uint64
}

var activeRuntimeIdentity = &runtimeIdentityManager{}

func (m *runtimeIdentityManager) snapshot() RuntimeIdentity {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.current
}

func (m *runtimeIdentityManager) identityJSON() string {
	snap := m.snapshot()
	snap.Status = "ok"
	data, _ := json.Marshal(snap)
	return string(data)
}

// validate 要求 runtime token 必须存在且等于当前生效 token；其余字段若提供则必须匹配。
func (m *runtimeIdentityManager) validate(token, profileID, configVersion string, configRevision int64) error {
	if strings.TrimSpace(token) == "" {
		return newIdentityMismatchError("缺少 runtimeToken")
	}
	m.mu.RLock()
	current := m.current
	m.mu.RUnlock()
	if current.RuntimeToken == "" {
		return newIdentityMismatchError("当前没有生效配置")
	}
	if token != current.RuntimeToken {
		return newIdentityMismatchError("runtimeToken 已过期")
	}
	if profileID != "" && profileID != current.ProfileID {
		return newIdentityMismatchError("profileId 不匹配")
	}
	if configVersion != "" && configVersion != current.ConfigVersion {
		return newIdentityMismatchError("configVersion 不匹配")
	}
	if configRevision != 0 && configRevision != current.ConfigRevision {
		return newIdentityMismatchError("configRevision 不匹配")
	}
	return nil
}

func newIdentityMismatchError(reason string) error {
	return fmt.Errorf("%s: %s，配置已切换，请基于当前配置重试", ConfigIdentityMismatchMarker, reason)
}

func contentVersionHash(data []byte) string {
	if len(data) == 0 {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// commit 仅在配置成功应用后调用；每次成功应用都会签发唯一且不复用的 runtimeToken。
// 失败路径不会调用。显式 configVersion 优先，否则使用 fallbackVersion（内容 hash，可为空）。
// 显式正数 configRevision 原样保留，否则在当前 revision 上自增。
func (m *runtimeIdentityManager) commit(profileID, explicitVersion string, explicitRevision int64, fallbackVersion string) RuntimeIdentity {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.tokenSeq++
	version := strings.TrimSpace(explicitVersion)
	if version == "" {
		version = fallbackVersion
	}
	revision := explicitRevision
	if revision <= 0 {
		revision = m.current.ConfigRevision + 1
	}
	m.current = RuntimeIdentity{
		ProfileID:      profileID,
		ConfigVersion:  version,
		ConfigRevision: revision,
		RuntimeToken:   strconv.FormatUint(m.tokenSeq, 10),
	}
	return m.current
}

// clear 用于 StopClash/shutdown：清空当前身份并拒绝后续写操作，但保留 token 序列避免复用。
func (m *runtimeIdentityManager) clear() {
	m.mu.Lock()
	m.current = RuntimeIdentity{}
	m.mu.Unlock()
}

func (m *runtimeIdentityManager) identityFields() map[string]any {
	snap := m.snapshot()
	return map[string]any{
		"profileId":      snap.ProfileID,
		"configVersion":  snap.ConfigVersion,
		"configRevision": snap.ConfigRevision,
		"runtimeToken":   snap.RuntimeToken,
	}
}

// identityFields 返回 handleGetProxies 顶层附加字段。
func identityFields() map[string]any {
	return activeRuntimeIdentity.identityFields()
}

// activeIdentityAssertion 捕获当前生效身份，用于旧单参 NAPI 调用在刷新期间做切换检测。
func activeIdentityAssertion() IdentityAssertion {
	snap := activeRuntimeIdentity.snapshot()
	return IdentityAssertion{
		ProfileID:      snap.ProfileID,
		ConfigVersion:  snap.ConfigVersion,
		ConfigRevision: snap.ConfigRevision,
		RuntimeToken:   snap.RuntimeToken,
	}
}

// decodeIdentityValue 解析 RPC/NAPI 传入的身份声明：支持 JSON 对象、JSON 对象字符串，
// 字段兼容 camelCase/kebab-case，revision 兼容数字与数字字符串。
func decodeIdentityValue(raw any) (IdentityAssertion, error) {
	var assertion IdentityAssertion
	if raw == nil {
		return assertion, errors.New("缺少身份声明")
	}
	if text, ok := raw.(string); ok {
		trimmed := strings.TrimSpace(text)
		if trimmed == "" {
			return assertion, errors.New("缺少身份声明")
		}
		if err := json.Unmarshal([]byte(trimmed), &assertion); err != nil {
			return IdentityAssertion{}, err
		}
		return assertion, nil
	}
	data, err := json.Marshal(raw)
	if err != nil {
		return IdentityAssertion{}, err
	}
	if err := json.Unmarshal(data, &assertion); err != nil {
		return IdentityAssertion{}, err
	}
	return assertion, nil
}

// 以下运行态共享变量不依赖 OHOS/cgo，宿主测试可直接驱动真实写路径。
var (
	homeDir               = ""
	applyLock             sync.Mutex
	lastAppliedSelections map[string]string
)

var _ = json.Valid
