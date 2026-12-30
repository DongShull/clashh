// validation.go：独立、无副作用的内核配置校验（宿主与 OHOS 共用）。
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/metacubex/mihomo/config"
	C "github.com/metacubex/mihomo/constant"
)

type validateConfigRequest struct {
	Content        string `json:"content,omitempty"`
	ContentStaging string `json:"contentStaging,omitempty"`
	ProfileID      string `json:"profileId,omitempty"`
	ConfigVersion  string `json:"configVersion,omitempty"`
}

type validationFailure struct {
	Status    string `json:"status"`
	Error     string `json:"error"`
	ErrorKind string `json:"errorKind,omitempty"`
	Transient bool   `json:"transient,omitempty"`
}

// decodeValidateConfigInput 兼容旧调用（直接 YAML/配置 JSON）与两种 JSON 请求信封：
// content 或 contentStaging。两者同时出现一律拒绝；contentStaging 只读取一次暂存
// 文件并把正文原样交给内核，绝不把正文再递归当作信封解析。
func decodeValidateConfigInput(data []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return data, nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return data, nil
	}
	rawContent, hasContent := fields["content"]
	rawStaging, hasStaging := fields["contentStaging"]
	if hasContent && hasStaging {
		return nil, newConfigStagingError("content 与 contentStaging 不能同时提供")
	}
	if hasStaging {
		token, err := decodeConfigStagingToken(rawStaging)
		if err != nil {
			return nil, err
		}
		return readConfigStagingFile(token, MaxConfigStagingValidateBytes)
	}
	if !hasContent {
		return data, nil
	}
	var content string
	if err := json.Unmarshal(rawContent, &content); err != nil {
		return nil, fmt.Errorf("配置参数格式错误: content 必须为字符串")
	}
	return []byte(content), nil
}

// isProviderUnavailableError 只对明显的网络/外部服务暂时不可达错误做保守分类，
// 普通结构/字段错误仍返回不可重试的 invalid。
func isProviderUnavailableError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	// 客户端/宿主连接错误不是供应商不可用，必须由上层按连接错误处理。
	for _, needle := range []string{
		"rpc_not_connected",
		"rpc not connected",
		"host unavailable",
		"内核不可用",
		"宿主不可用",
	} {
		if strings.Contains(msg, needle) {
			return false
		}
	}
	for _, needle := range []string{
		"context deadline exceeded",
		"i/o timeout",
		"connection refused",
		"connection reset",
		"no such host",
		"network is unreachable",
		"host is unreachable",
		"temporary failure in name resolution",
		"tls handshake timeout",
		"client.timeout exceeded",
		"too many redirects",
	} {
		if strings.Contains(msg, needle) {
			return true
		}
	}
	return false
}

func validateConfigErrorResult(err error) string {
	if err == nil {
		return validateConfigResult(nil)
	}
	if isConfigStagingError(err) {
		return validateConfigResult(err)
	}
	if isProviderUnavailableError(err) {
		payload, marshalErr := json.Marshal(validationFailure{
			Status:    "invalid",
			Error:     err.Error(),
			ErrorKind: "provider_unavailable",
			Transient: true,
		})
		if marshalErr == nil {
			return string(payload)
		}
	}
	return validateConfigResult(err)
}

// handleValidateConfig 使用原生 config.ParseWithOptions 做结构校验。
// 每次验证使用独立随机 namespace 与临时 provider-cache 根，跳过运行时全局状态更新、
// Geo 初始化/下载与 fake-ip cache.db 持久化；不触碰活动配置、身份、监听器或业务目录。
func handleValidateConfig(data []byte) string {
	content, err := decodeValidateConfigInput(data)
	if err != nil {
		// 暂存/信封参数错误属于调用方 invalid，不进入网络错误分类。
		return validateConfigResult(err)
	}
	root, err := C.CreateProviderValidationRoot(homeDir)
	if err != nil {
		return validateConfigErrorResult(err)
	}
	defer func() { _ = os.RemoveAll(root) }()
	namespace := "validation-" + contentVersionHash([]byte(root))[:16]
	_, parseErr := config.ParseWithOptions(content, config.ParseOptions{
		ProviderNamespace: namespace,
		ProviderCacheRoot: root,
		Validation:        true,
	})
	if parseErr != nil {
		return validateConfigErrorResult(parseErr)
	}
	return validateConfigResult(nil)
}
