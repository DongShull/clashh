// provider_cache_cleanup.go：按配置/供应商安全清理生成缓存的安全原语（宿主与 OHOS 共用）。
package main

import (
	"errors"
	"path/filepath"
	"strings"

	C "github.com/metacubex/mihomo/constant"
)

func providerCacheRootForHome() (string, error) {
	home := strings.TrimSpace(homeDir)
	if home == "" {
		return "", errors.New("内核尚未初始化")
	}
	abs, err := filepath.Abs(filepath.Clean(home))
	if err != nil {
		return "", err
	}
	return filepath.Join(abs, C.ProviderCacheDirName), nil
}

// cleanupProviderCacheProfile 只清理指定有效 profile 命名空间生成的缓存；
// 空/非法/legacy 命名空间会被拒绝，避免误删归属不明或共享回退缓存。
func cleanupProviderCacheProfile(profileID string) error {
	if !C.ProviderCacheNamespaceValid(profileID) {
		return errors.New("invalid profile id for provider cache cleanup")
	}
	root, err := providerCacheRootForHome()
	if err != nil {
		return err
	}
	return C.CleanupProviderCacheProfile(root, profileID)
}

// cleanupProviderCacheProvider 只清理指定 profile 下单个类型/名称供应商的生成缓存。
func cleanupProviderCacheProvider(profileID, kind, name string) error {
	if !C.ProviderCacheNamespaceValid(profileID) {
		return errors.New("invalid profile id for provider cache cleanup")
	}
	root, err := providerCacheRootForHome()
	if err != nil {
		return err
	}
	return C.CleanupProviderCacheProvider(root, kind, profileID, name)
}
