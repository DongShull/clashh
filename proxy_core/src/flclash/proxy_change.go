// proxy_change.go：代理节点切换的校验与提交路径（宿主与 OHOS 共用，可单测）。
package main

import (
	"encoding/json"
	"fmt"

	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/component/profile/cachefile"
	"github.com/metacubex/mihomo/tunnel"
)

// ChangeProxyParams：切换节点参数（含配置身份校验字段）。
type ChangeProxyParams struct {
	GroupName      *string `json:"group-name"`
	ProxyName      *string `json:"proxy-name"`
	ProfileID      string  `json:"profile-id,omitempty"`
	ConfigVersion  string  `json:"config-version,omitempty"`
	ConfigRevision int64   `json:"config-revision,omitempty"`
	RuntimeToken   string  `json:"runtime-token,omitempty"`
}

var (
	changeProxyResolveGroup = func(group string) (outboundgroup.SelectAble, error) {
		proxy := tunnel.Proxies()[group]
		if proxy == nil {
			return nil, fmt.Errorf("代理组不存在: %s", group)
		}
		selector, ok := proxy.Adapter().(outboundgroup.SelectAble)
		if !ok {
			return nil, fmt.Errorf("不是可切换的代理组: %s", group)
		}
		return selector, nil
	}
	persistSelectedProxy = func(group, proxy string) {
		cachefile.Cache().SetSelected(group, proxy)
	}
)

// handleChangeProxy：切换代理节点。
// 成功必须返回空字符串、失败返回错误文本：App 以“返回值非空”判定失败。
// 在 applyLock 下先校验配置身份；旧 token/不匹配时绝不触达 selector、内存选择或持久化缓存。
func handleChangeProxy(data string, fn func(string)) {
	var params ChangeProxyParams
	if err := json.Unmarshal([]byte(data), &params); err != nil ||
		params.GroupName == nil || params.ProxyName == nil {
		fn(changeProxyError("参数错误"))
		return
	}
	applyLock.Lock()
	defer applyLock.Unlock()
	if err := activeRuntimeIdentity.validate(params.RuntimeToken, params.ProfileID, params.ConfigVersion, params.ConfigRevision); err != nil {
		fn(changeProxyError(err.Error()))
		return
	}
	selector, err := changeProxyResolveGroup(*params.GroupName)
	if err != nil {
		fn(changeProxyError(err.Error()))
		return
	}
	if err := selector.Set(*params.ProxyName); err != nil {
		fn(changeProxyError(err.Error()))
		return
	}
	// 与公开 mihomo 的 API 路由一致：持久化选择，配置重载后仍保持该节点。
	// A DNS-only rebuild must retain a choice just made while connected.
	if lastAppliedSelections == nil {
		lastAppliedSelections = make(map[string]string)
	}
	lastAppliedSelections[*params.GroupName] = *params.ProxyName
	persistSelectedProxy(*params.GroupName, *params.ProxyName)
	fn(changeProxySuccess())
}
