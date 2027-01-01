package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/http"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/mihomo/tunnel"
)

type aiTarget struct{ name, url string }

var aiTargets = []aiTarget{
	{"ipwho", "https://ipwho.is/?lang=zh-CN"},
	{"ipquery", "https://api.ipquery.io/?format=json"},
	{"ChatGPT", "https://chatgpt.com/cdn-cgi/trace"},
	{"OpenAI API", "https://api.openai.com/v1/models"},
	{"Claude", "https://claude.ai/cdn-cgi/trace"},
	{"Anthropic API", "https://api.anthropic.com/v1/models"},
	{"Gemini API", "https://generativelanguage.googleapis.com/v1beta/models"},
	{"Grok", "https://grok.com/cdn-cgi/trace"},
	{"Perplexity", "https://www.perplexity.ai/cdn-cgi/trace"},
	{"checkip", "https://checkip.amazonaws.com"},
}

type aiRisk struct {
	Datacenter *bool `json:"is_datacenter"`
	VPN        *bool `json:"is_vpn"`
	Proxy      *bool `json:"is_proxy"`
	Tor        *bool `json:"is_tor"`
	Mobile     *bool `json:"is_mobile"`
	Score      *int  `json:"risk_score"`
}

type aiResult struct {
	Name    string  `json:"name"`
	Verdict string  `json:"verdict"`
	Status  int     `json:"status"`
	Elapsed int64   `json:"elapsedMs"`
	Failure string  `json:"failure"`
	Phase   string  `json:"phase"`
	IP      string  `json:"ip"`
	Loc     string  `json:"loc"`
	Warp    string  `json:"warp"`
	Country string  `json:"country"`
	City    string  `json:"city"`
	ASN     string  `json:"asn"`
	ISP     string  `json:"isp"`
	Risk    *aiRisk `json:"risk,omitempty"`
}

func validIP(s string) string {
	if ip := net.ParseIP(strings.TrimSpace(s)); ip != nil {
		return ip.String()
	}
	return ""
}

func parseAI(name string, status int, body string) aiResult {
	r := aiResult{Name: name, Status: status, Verdict: "unknown"}
	switch name {
	case "OpenAI API":
		if status == 401 {
			r.Verdict = "key"
		} else if status == 403 && strings.Contains(body, "unsupported_country") {
			r.Verdict = "region"
		}
	case "Anthropic API":
		if status == 401 {
			r.Verdict = "key"
		} else if status == 403 {
			r.Verdict = "denied"
		}
	case "Gemini API":
		if status == 400 && strings.Contains(body, "User location is not supported") {
			r.Verdict = "region"
		}
	case "ChatGPT", "Claude", "Grok", "Perplexity":
		if status != 200 {
			return r
		}
		for _, line := range strings.Split(body, "\n") {
			k, v, _ := strings.Cut(strings.TrimSpace(line), "=")
			switch k {
			case "ip":
				r.IP = validIP(v)
			case "loc":
				r.Loc = v
			case "warp":
				if v == "on" || v == "off" || v == "plus" {
					r.Warp = v
				}
			}
		}
		if r.IP != "" && len(r.Loc) == 2 {
			r.Verdict = "trace"
		} else {
			r.IP, r.Loc, r.Warp = "", "", ""
		}
	case "checkip":
		if status == 200 {
			r.IP = validIP(body)
		}
	case "ipwho", "ipquery":
		if status != 200 {
			return r
		}
		var data struct {
			IP, Country, City string
			Code              string `json:"country_code"`
			Success           *bool
			Connection        struct {
				ASN      json.Number
				ISP, Org string
			}
			Location struct {
				Country, City string
				Code          string `json:"country_code"`
			}
			ISP  struct{ ASN, ISP, Org string }
			Risk *aiRisk
		}
		if json.Unmarshal([]byte(body), &data) != nil || data.Success != nil && !*data.Success {
			return r
		}
		if r.IP = validIP(data.IP); r.IP == "" {
			return r
		}
		if name == "ipwho" {
			r.Country, r.City, r.Loc = data.Country, data.City, data.Code
			r.ASN, r.ISP = string(data.Connection.ASN), data.Connection.ISP
			if r.ISP == "" {
				r.ISP = data.Connection.Org
			}
		} else {
			r.Country, r.City, r.Loc = data.Location.Country, data.Location.City, data.Location.Code
			r.ASN, r.ISP, r.Risk = data.ISP.ASN, data.ISP.ISP, data.Risk
			if r.ISP == "" {
				r.ISP = data.ISP.Org
			}
		}
	}
	if r.Loc != "" && (len(r.Loc) != 2 || r.Loc[0] < 'A' || r.Loc[0] > 'Z' || r.Loc[1] < 'A' || r.Loc[1] > 'Z') {
		r.Loc = ""
		r.Verdict = "unknown"
	}
	return r
}

func requestAI(parent context.Context, leaf C.Proxy, target aiTarget) (r aiResult) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(parent, 6*time.Second)
	defer cancel()
	trace := new(probeTrace)
	r.Name = target.name
	var err error
	defer func() {
		r.Elapsed = time.Since(start).Milliseconds()
		if err != nil {
			r.Failure = probeFailure(err)
			r.Phase = trace.phase()
			r.Verdict = "failed"
		}
	}()
	if _, err = validateBandwidthURL(target.url); err != nil {
		return
	}
	c, err := buildProxiedHTTPClient(leaf, 4*time.Second, ctx)
	if err != nil {
		return
	}
	defer c.CloseIdleConnections()
	req, err := http.NewRequestWithContext(trace.context(ctx), http.MethodGet, target.url, nil)
	if err != nil {
		return
	}
	req.Header.Set("Cache-Control", "no-store")
	resp, err := c.Do(req)
	if err != nil {
		return
	}
	defer resp.Body.Close()
	r.Status = resp.StatusCode
	body, err := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
	if err != nil {
		return
	}
	return parseAI(target.name, r.Status, string(body))
}

type aiSnapshot struct {
	ID      string     `json:"taskId"`
	Leaf    string     `json:"leaf"`
	State   string     `json:"state"`
	Failure string     `json:"failure"`
	Results []aiResult `json:"results"`
}

type aiManager struct {
	mu     sync.Mutex
	seq    uint64
	active string
	cancel context.CancelFunc
	tasks  map[string]*aiSnapshot
	order  []string
}

var defaultAI aiManager

func encodeAI(s aiSnapshot) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func aiError(f string) string {
	s := aiSnapshot{State: "error", Failure: f, Results: []aiResult{}}
	if f == "cancelled" {
		s.State = f
	}
	return encodeAI(s)
}

func handleAIProbe(action, data string) string {
	switch action {
	case "start":
		var p struct {
			Identity IdentityAssertion `json:"identity"`
			Group    string            `json:"group-name"`
			Proxy    string            `json:"proxy-name"`
		}
		if json.Unmarshal([]byte(data), &p) != nil {
			return aiError("invalid")
		}
		if !applyLock.TryLock() {
			return aiError("busy")
		}
		defer applyLock.Unlock()
		id := p.Identity
		if activeRuntimeIdentity.validate(id.RuntimeToken, id.ProfileID, id.ConfigVersion, id.ConfigRevision) != nil {
			return aiError("cancelled")
		}
		proxy, reason := lookupProxyForGroup(tunnel.Proxies(), tunnel.Providers(), p.Group, p.Proxy)
		if proxy == nil {
			return aiError(reason)
		}
		return defaultAI.start(proxy, aiTargets)
	case "cancel", "query":
		return defaultAI.snapshot(data, action == "cancel")
	}
	return aiError("invalid")
}

func (m *aiManager) start(proxy C.Proxy, targets []aiTarget) string {
	u, err := validateBandwidthURL(targets[0].url)
	if err != nil {
		return aiError("invalid")
	}
	meta, err := urlToTargetMetadata(u)
	if err != nil {
		return aiError("invalid")
	}
	leaf, reason := pinProbeExit(proxy, &meta)
	if reason != "" {
		return aiError(reason)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != "" {
		return aiError("busy")
	}
	m.seq++
	id := fmt.Sprintf("ai-%d", m.seq)
	s := &aiSnapshot{ID: id, Leaf: leaf.Name(), State: "running", Results: make([]aiResult, len(targets))}
	for i, target := range targets {
		s.Results[i] = aiResult{Name: target.name, Verdict: "pending"}
	}
	if m.tasks == nil {
		m.tasks = make(map[string]*aiSnapshot)
	}
	m.tasks[id] = s
	m.order = append(m.order, id)
	if len(m.order) > 32 {
		delete(m.tasks, m.order[0])
		m.order = m.order[1:]
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	m.active, m.cancel = id, cancel
	go m.execute(ctx, leaf, s, targets)
	return encodeAI(*s)
}

func (m *aiManager) finish(state, failure string) {
	s := m.tasks[m.active]
	s.State, s.Failure = state, failure
	for i := range s.Results {
		r := &s.Results[i]
		if r.Verdict == "pending" {
			if r.Name == "checkip" {
				r.Verdict = "skipped"
			} else if state == "cancelled" {
				r.Verdict = "cancelled"
			} else {
				r.Verdict = "failed"
				r.Failure = failure
			}
		}
	}
	m.cancel()
	m.active, m.cancel = "", nil
}

func (m *aiManager) cancelAll() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != "" {
		m.finish("cancelled", "cancelled")
	}
}

func (m *aiManager) snapshot(id string, cancel bool) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	s := m.tasks[id]
	if s == nil {
		return aiError("missing")
	}
	if cancel && m.active == id {
		m.finish("cancelled", "cancelled")
	}
	return encodeAI(*s)
}

// checkip runs only if both database lookups have finished without an IP.
func (m *aiManager) execute(ctx context.Context, leaf C.Proxy, s *aiSnapshot, targets []aiTarget) {
	var workers sync.WaitGroup
	databases := 0
	ready := make(chan struct{})
	jobs := make(chan int, len(targets))
	for i, target := range targets {
		if target.name == "ipwho" || target.name == "ipquery" {
			databases++
		}
		jobs <- i
	}
	close(jobs)
	if databases == 0 {
		close(ready)
	}
	var haveIP bool
	for range 4 {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for i := range jobs {
				if ctx.Err() != nil {
					return
				}
				target := targets[i]
				if target.name == "checkip" {
					select {
					case <-ready:
					case <-ctx.Done():
						return
					}
					if haveIP {
						continue
					}
				}
				if ctx.Err() != nil {
					return
				}
				result := requestAI(ctx, leaf, target)
				m.mu.Lock()
				if m.active == s.ID {
					s.Results[i] = result
				}
				if target.name == "ipwho" || target.name == "ipquery" {
					haveIP = haveIP || result.IP != ""
					databases--
					if databases == 0 {
						close(ready)
					}
				}
				m.mu.Unlock()
			}
		}()
	}
	workers.Wait()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.active != s.ID {
		return
	}
	if ctx.Err() != nil {
		m.finish("error", probeFailure(ctx.Err()))
		return
	}
	for _, r := range s.Results {
		if r.Failure == "" && r.Name != "ipwho" && r.Name != "ipquery" && r.Name != "checkip" {
			m.finish("done", "")
			return
		}
	}
	m.finish("error", "other")
}
