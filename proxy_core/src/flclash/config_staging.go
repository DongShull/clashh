// config_staging.go：大配置安全暂存协议（宿主与 OHOS 共用）。
// ArkTS 将完整请求写入 <homeDir>/config-staging/<32位小写hex>.json，
// Go 内核只接受严格 token 并自行校验目录/文件，不信任客户端路径或内容。
package main

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	// ConfigStagingDirName 是应用数据目录下唯一的配置暂存目录名。
	ConfigStagingDirName = "config-staging"
	// configStagingTokenLength 是 ArkTS 与 Go 共享的 token 长度（32 位小写 hex）。
	configStagingTokenLength = 32
	// MaxConfigStagingValidateBytes：ValidConfig 暂存正文上限（32 MiB）。
	// 10 MiB UTF-16 字符按最坏 3 字节 UTF-8 约 30 MiB，留 JSON 边界余量。
	MaxConfigStagingValidateBytes int64 = 32 * 1024 * 1024
	// MaxConfigStagingUpdateBytes：UpdateConfig 暂存完整请求上限（72 MiB）。
	// 10 MiB 字符的极端 JSON 转义约 60 MiB，留余量。
	MaxConfigStagingUpdateBytes int64 = 72 * 1024 * 1024
)

// configStagingError 是请求/暂存文件自身的错误，永远属于 invalid，不能归类为
// provider_unavailable；错误文本只给出稳定原因，不携带 home/文件路径或正文。
type configStagingError struct {
	message string
}

func (e *configStagingError) Error() string { return e.message }

func newConfigStagingError(message string) error {
	return &configStagingError{message: message}
}

func isConfigStagingError(err error) bool {
	var target *configStagingError
	return errors.As(err, &target)
}

// isValidConfigStagingToken 只接受 32 位小写十六进制字符，拒绝大小写混杂、
// 路径分隔符、点段、NUL、空白与任意其他字符。
func isValidConfigStagingToken(token string) bool {
	if len(token) != configStagingTokenLength {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// isConfigStagingFileName 只匹配 <32位小写hex>.json；用于启动清理，
// 其它名称（含目录、符号链接名、旧前缀文件）一律不视为本机制文件。
func isConfigStagingFileName(name string) bool {
	if !strings.HasSuffix(name, ".json") {
		return false
	}
	return isValidConfigStagingToken(strings.TrimSuffix(name, ".json"))
}

// decodeConfigStagingToken 解析信封中的 token 字段。
func decodeConfigStagingToken(raw json.RawMessage) (string, error) {
	var token string
	if err := json.Unmarshal(raw, &token); err != nil {
		return "", newConfigStagingError("配置暂存参数格式错误")
	}
	if !isValidConfigStagingToken(token) {
		return "", newConfigStagingError("配置暂存 token 无效")
	}
	return token, nil
}

// resolveConfigStagingDir 校验 homeDir 与 config-staging 都是真实目录而非符号链接，
// 且解析后的暂存目录严格等于 <解析后的 homeDir>/config-staging。
func resolveConfigStagingDir(home string) (string, error) {
	if home == "" || !filepath.IsAbs(home) {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	cleanHome := filepath.Clean(home)
	homeInfo, err := os.Lstat(cleanHome)
	if err != nil || homeInfo.Mode()&os.ModeSymlink != 0 || !homeInfo.IsDir() {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	realHome, err := filepath.EvalSymlinks(cleanHome)
	if err != nil {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	realHomeInfo, err := os.Lstat(realHome)
	if err != nil || realHomeInfo.Mode()&os.ModeSymlink != 0 || !realHomeInfo.IsDir() {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	staging := filepath.Join(cleanHome, ConfigStagingDirName)
	stagingInfo, err := os.Lstat(staging)
	if err != nil || stagingInfo.Mode()&os.ModeSymlink != 0 || !stagingInfo.IsDir() {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	realStaging, err := filepath.EvalSymlinks(staging)
	if err != nil {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	expectedStaging := filepath.Join(realHome, ConfigStagingDirName)
	if filepath.Clean(realStaging) != expectedStaging {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	realStagingInfo, err := os.Lstat(realStaging)
	if err != nil || realStagingInfo.Mode()&os.ModeSymlink != 0 || !realStagingInfo.IsDir() {
		return "", newConfigStagingError("配置暂存目录不可用")
	}
	return expectedStaging, nil
}

// readConfigStagingFile 按固定 token 路径读取暂存文件。先 Lstat 拒绝符号链接/
// 目录/设备，再打开并以 fstat+SameFile 复核，使用 LimitReader 做有界读取。
func readConfigStagingFile(token string, maxBytes int64) ([]byte, error) {
	if !isValidConfigStagingToken(token) {
		return nil, newConfigStagingError("配置暂存 token 无效")
	}
	if maxBytes <= 0 {
		return nil, newConfigStagingError("配置暂存文件过大")
	}
	dir, err := resolveConfigStagingDir(homeDir)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, token+".json")
	if filepath.Dir(path) != dir {
		return nil, newConfigStagingError("配置暂存 token 无效")
	}
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, newConfigStagingError("配置暂存文件不存在")
		}
		return nil, newConfigStagingError("配置暂存文件读取失败")
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, newConfigStagingError("配置暂存文件必须为普通文件")
	}
	if info.Size() <= 0 {
		return nil, newConfigStagingError("配置暂存文件为空")
	}
	if info.Size() > maxBytes {
		return nil, newConfigStagingError("配置暂存文件过大")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, newConfigStagingError("配置暂存文件读取失败")
	}
	defer f.Close()
	current, err := f.Stat()
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(info, current) {
		return nil, newConfigStagingError("配置暂存文件必须为普通文件")
	}
	if current.Size() <= 0 {
		return nil, newConfigStagingError("配置暂存文件为空")
	}
	if current.Size() > maxBytes {
		return nil, newConfigStagingError("配置暂存文件过大")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, newConfigStagingError("配置暂存文件读取失败")
	}
	if len(data) == 0 {
		return nil, newConfigStagingError("配置暂存文件为空")
	}
	if int64(len(data)) > maxBytes {
		return nil, newConfigStagingError("配置暂存文件过大")
	}
	return data, nil
}

// prepareConfigStagingDir 在 initHomeDir 启动时安全创建暂存目录，并清理本机制
// 遗留的严格 token 普通文件。只处理目录直接子项：不跟随符号链接、不递归、
// 不删除其它命名文件、目录或旧 provider-cache。
func prepareConfigStagingDir(home string) error {
	if home == "" || !filepath.IsAbs(home) {
		return newConfigStagingError("配置暂存目录不可用")
	}
	cleanHome := filepath.Clean(home)
	homeInfo, err := os.Lstat(cleanHome)
	if err != nil || homeInfo.Mode()&os.ModeSymlink != 0 || !homeInfo.IsDir() {
		return newConfigStagingError("配置暂存目录不可用")
	}
	realHome, err := filepath.EvalSymlinks(cleanHome)
	if err != nil {
		return newConfigStagingError("配置暂存目录不可用")
	}
	realHomeInfo, err := os.Lstat(realHome)
	if err != nil || realHomeInfo.Mode()&os.ModeSymlink != 0 || !realHomeInfo.IsDir() {
		return newConfigStagingError("配置暂存目录不可用")
	}
	staging := filepath.Join(cleanHome, ConfigStagingDirName)
	info, err := os.Lstat(staging)
	if os.IsNotExist(err) {
		if mkErr := os.Mkdir(staging, 0o700); mkErr != nil && !os.IsExist(mkErr) {
			return newConfigStagingError("配置暂存目录不可用")
		}
		info, err = os.Lstat(staging)
	}
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return newConfigStagingError("配置暂存目录不可用")
	}
	realStaging, err := filepath.EvalSymlinks(staging)
	if err != nil {
		return newConfigStagingError("配置暂存目录不可用")
	}
	expectedStaging := filepath.Join(realHome, ConfigStagingDirName)
	if filepath.Clean(realStaging) != expectedStaging {
		return newConfigStagingError("配置暂存目录不可用")
	}
	realStagingInfo, err := os.Lstat(realStaging)
	if err != nil || realStagingInfo.Mode()&os.ModeSymlink != 0 || !realStagingInfo.IsDir() {
		return newConfigStagingError("配置暂存目录不可用")
	}
	entries, err := os.ReadDir(realStaging)
	if err != nil {
		return newConfigStagingError("配置暂存目录不可用")
	}
	for _, entry := range entries {
		name := entry.Name()
		if !isConfigStagingFileName(name) {
			continue
		}
		fullPath := filepath.Join(realStaging, name)
		fileInfo, statErr := os.Lstat(fullPath)
		if statErr != nil || fileInfo.Mode()&os.ModeSymlink != 0 || !fileInfo.Mode().IsRegular() {
			continue
		}
		// os.Remove 对普通路径只删除该目录项；即使发生竞态替换为符号链接，
		// 也只会移除链接本身，不会跟随修改目标文件。
		_ = os.Remove(fullPath)
	}
	return nil
}
