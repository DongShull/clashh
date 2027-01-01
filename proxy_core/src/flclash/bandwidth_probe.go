package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/metacubex/http"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
	"github.com/metacubex/mihomo/tunnel"
)

const (
	defaultBandwidthDownloadURL   = "https://speed.cloudflare.com/__down?bytes=10485760"
	defaultBandwidthDownloadBytes = int64(10 * 1024 * 1024)
	minBandwidthDownloadBytes     = int64(256 * 1024)
	maxBandwidthDownloadBytes     = int64(100 * 1024 * 1024)

	minBandwidthUploadBytes = int64(128 * 1024)
	maxBandwidthUploadBytes = int64(25 * 1024 * 1024)

	defaultBandwidthTimeoutMs = int64(20000)
	minBandwidthTimeoutMs     = int64(3000)
	maxBandwidthTimeoutMs     = int64(60000)

	minValidDownloadBytes    = int64(1024)
	bandwidthChunkBytes      = 32 * 1024
	bandwidthWindowDuration  = 800 * time.Millisecond
	bandwidthMinWindowSpan   = 100 * time.Millisecond
	bandwidthMaxHistoryTasks = 32
	bandwidthMaxRedirects    = 3
)

// BandwidthTestParams defines a single node/group bandwidth test request.
type BandwidthTestParams struct {
	Identity      IdentityAssertion `json:"identity"`
	GroupName     string            `json:"group-name,omitempty"`
	ProxyName     string            `json:"proxy-name"`
	DownloadURL   string            `json:"download-url"`
	UploadURL     string            `json:"upload-url,omitempty"`
	DownloadBytes int64             `json:"download-bytes"`
	UploadBytes   int64             `json:"upload-bytes,omitempty"`
	TimeoutMs     int64             `json:"timeout-ms"`
}

// BandwidthTestSnapshot is the JSON payload returned to ArkTS on start/query.
type BandwidthTestSnapshot struct {
	TaskID              string  `json:"taskId"`
	State               string  `json:"state"`
	Phase               string  `json:"phase"`
	ProxyName           string  `json:"proxyName"`
	GroupName           string  `json:"groupName,omitempty"`
	DownloadBytes       int64   `json:"downloadBytes"`
	DownloadTargetBytes int64   `json:"downloadTargetBytes"`
	DownloadCurrentMbps float64 `json:"downloadCurrentMbps"`
	DownloadAvgMbps     float64 `json:"downloadAvgMbps"`
	DownloadElapsedMs   int64   `json:"downloadElapsedMs"`
	UploadBytes         int64   `json:"uploadBytes"`
	UploadTargetBytes   int64   `json:"uploadTargetBytes"`
	UploadCurrentMbps   float64 `json:"uploadCurrentMbps"`
	UploadAvgMbps       float64 `json:"uploadAvgMbps"`
	UploadElapsedMs     int64   `json:"uploadElapsedMs"`
	ElapsedMs           int64   `json:"elapsedMs"`
	Failure             string  `json:"failure"`
}

type bandwidthSample struct {
	at    time.Time
	bytes int64
}

type bandwidthMeter struct {
	startedAt time.Time
	endedAt   time.Time
	bytes     int64
	samples   []bandwidthSample
}

func (m *bandwidthMeter) start(now time.Time) {
	m.startedAt = now
	m.endedAt = time.Time{}
	m.bytes = 0
	m.samples = append(m.samples[:0], bandwidthSample{at: now, bytes: 0})
}

func (m *bandwidthMeter) add(n int64, now time.Time) {
	if n <= 0 {
		return
	}
	if m.startedAt.IsZero() {
		m.start(now)
	}
	m.bytes += n
	cutoff := now.Add(-bandwidthWindowDuration)
	// Keep one anchor sample just before cutoff so window span remains accurate.
	drop := 0
	for drop+1 < len(m.samples) && m.samples[drop+1].at.Before(cutoff) {
		drop++
	}
	if drop > 0 {
		m.samples = append(m.samples[:0], m.samples[drop:]...)
	}
	// Aggregate tight read loops to bound the sliding window on fast links.
	if i := len(m.samples) - 1; i > 0 && now.Sub(m.samples[i-1].at) < 25*time.Millisecond {
		m.samples[i] = bandwidthSample{at: now, bytes: m.bytes}
	} else {
		m.samples = append(m.samples, bandwidthSample{at: now, bytes: m.bytes})
	}
}

func (m *bandwidthMeter) finish(now time.Time) {
	if !m.startedAt.IsZero() && m.endedAt.IsZero() {
		m.endedAt = now
	}
}

func (m *bandwidthMeter) elapsed(now time.Time) time.Duration {
	if m.startedAt.IsZero() {
		return 0
	}
	end := now
	if !m.endedAt.IsZero() {
		end = m.endedAt
	}
	d := end.Sub(m.startedAt)
	if d < 0 {
		return 0
	}
	return d
}

func roundMbps(value float64) float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
		return 0
	}
	return math.Round(value*100) / 100
}

func bytesToMbps(bytes int64, elapsed time.Duration) float64 {
	if bytes <= 0 || elapsed <= 0 {
		return 0
	}
	secs := elapsed.Seconds()
	if secs < 0.005 {
		secs = 0.005
	}
	return roundMbps((float64(bytes) * 8.0) / (secs * 1_000_000.0))
}

func (m *bandwidthMeter) avgMbps(now time.Time) float64 {
	return bytesToMbps(m.bytes, m.elapsed(now))
}

func (m *bandwidthMeter) currentMbps(now time.Time) float64 {
	if m.bytes <= 0 || m.startedAt.IsZero() {
		return 0
	}
	if !m.endedAt.IsZero() {
		return m.avgMbps(m.endedAt)
	}
	if len(m.samples) >= 2 {
		last := m.samples[len(m.samples)-1]
		anchor := m.samples[0]
		if now.Sub(last.at) >= bandwidthWindowDuration {
			return 0
		}
		for _, sample := range m.samples[1 : len(m.samples)-1] {
			if !sample.at.Before(now.Add(-bandwidthWindowDuration)) {
				anchor = sample
				break
			}
		}
		span := now.Sub(anchor.at)
		if span >= bandwidthMinWindowSpan {
			delta := last.bytes - anchor.bytes
			if delta > 0 {
				return bytesToMbps(delta, span)
			}
		}
	}
	return m.avgMbps(now)
}

func validateBandwidthURL(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, fmt.Errorf("empty url")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, err
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return nil, fmt.Errorf("https required")
	}
	if parsed.Hostname() == "" || parsed.User != nil {
		return nil, fmt.Errorf("invalid host")
	}
	return parsed, nil
}

func normalizeBandwidthParams(params BandwidthTestParams) (BandwidthTestParams, *url.URL, *url.URL, string) {
	out := params
	if strings.TrimSpace(out.ProxyName) == "" {
		return out, nil, nil, "invalid"
	}
	if strings.TrimSpace(out.DownloadURL) == "" {
		out.DownloadURL = defaultBandwidthDownloadURL
	}
	dlURL, err := validateBandwidthURL(out.DownloadURL)
	if err != nil {
		return out, nil, nil, "invalid"
	}
	out.DownloadURL = dlURL.String()

	if out.DownloadBytes <= 0 {
		out.DownloadBytes = defaultBandwidthDownloadBytes
	}
	if out.DownloadBytes < minBandwidthDownloadBytes {
		out.DownloadBytes = minBandwidthDownloadBytes
	}
	if out.DownloadBytes > maxBandwidthDownloadBytes {
		out.DownloadBytes = maxBandwidthDownloadBytes
	}
	if dlURL.Hostname() == "speed.cloudflare.com" && dlURL.Path == "/__down" {
		q := dlURL.Query()
		q.Set("bytes", fmt.Sprint(out.DownloadBytes))
		dlURL.RawQuery = q.Encode()
		out.DownloadURL = dlURL.String()
	}

	var ulURL *url.URL
	if out.UploadBytes > 0 {
		trimmedUp := strings.TrimSpace(out.UploadURL)
		if trimmedUp == "" {
			out.UploadBytes = 0
		} else {
			parsedUp, upErr := validateBandwidthURL(trimmedUp)
			if upErr != nil {
				return out, nil, nil, "invalid"
			}
			ulURL = parsedUp
			out.UploadURL = parsedUp.String()
			if out.UploadBytes < minBandwidthUploadBytes {
				out.UploadBytes = minBandwidthUploadBytes
			}
			if out.UploadBytes > maxBandwidthUploadBytes {
				out.UploadBytes = maxBandwidthUploadBytes
			}
		}
	} else {
		out.UploadBytes = 0
		out.UploadURL = ""
	}

	if out.TimeoutMs <= 0 {
		out.TimeoutMs = defaultBandwidthTimeoutMs
	}
	if out.TimeoutMs < minBandwidthTimeoutMs {
		out.TimeoutMs = minBandwidthTimeoutMs
	}
	if out.TimeoutMs > maxBandwidthTimeoutMs {
		out.TimeoutMs = maxBandwidthTimeoutMs
	}
	return out, dlURL, ulURL, ""
}

func isNonProxyAdapterType(t C.AdapterType) bool {
	switch t {
	case C.Direct, C.Reject, C.RejectDrop, C.Compatible, C.Pass, C.PassRule, C.Rematch, C.Dns:
		return true
	default:
		return false
	}
}

func urlToTargetMetadata(parsed *url.URL) (C.Metadata, error) {
	var meta C.Metadata
	port := parsed.Port()
	if port == "" {
		port = "443"
	}
	if err := meta.SetRemoteAddress(net.JoinHostPort(parsed.Hostname(), port)); err != nil {
		return meta, err
	}
	meta.NetWork = C.TCP
	return meta, nil
}

// Pin one concrete adapter. Dialing the group after checking Unwrap could
// select a different exit (including DIRECT) on the next round-robin turn.
func pinProbeExit(cur C.Proxy, meta *C.Metadata) (C.Proxy, string) {
	for depth := 0; depth < 16 && cur != nil; depth++ {
		if isNonProxyAdapterType(cur.Type()) || cur.Type() == C.Relay {
			return nil, "direct_not_allowed"
		}
		switch cur.Type() {
		case C.Selector, C.Fallback, C.URLTest, C.LoadBalance:
			cur = cur.Unwrap(meta, false)
		default:
			return cur, ""
		}
	}
	return nil, "invalid"
}

type bandwidthTask struct {
	mu                  sync.Mutex
	id                  string
	proxyName           string
	groupName           string
	state               string
	phase               string
	failure             string
	startedAt           time.Time
	endedAt             time.Time
	downloadTargetBytes int64
	uploadTargetBytes   int64
	download            bandwidthMeter
	upload              bandwidthMeter
	cancel              context.CancelFunc
}

func (t *bandwidthTask) snapshot(now time.Time) BandwidthTestSnapshot {
	t.mu.Lock()
	defer t.mu.Unlock()
	end := now
	if !t.endedAt.IsZero() {
		end = t.endedAt
	}
	elapsed := end.Sub(t.startedAt)
	if elapsed < 0 {
		elapsed = 0
	}
	return BandwidthTestSnapshot{
		TaskID:              t.id,
		State:               t.state,
		Phase:               t.phase,
		ProxyName:           t.proxyName,
		GroupName:           t.groupName,
		DownloadBytes:       t.download.bytes,
		DownloadTargetBytes: t.downloadTargetBytes,
		DownloadCurrentMbps: t.download.currentMbps(now),
		DownloadAvgMbps:     t.download.avgMbps(now),
		DownloadElapsedMs:   t.download.elapsed(now).Milliseconds(),
		UploadBytes:         t.upload.bytes,
		UploadTargetBytes:   t.uploadTargetBytes,
		UploadCurrentMbps:   t.upload.currentMbps(now),
		UploadAvgMbps:       t.upload.avgMbps(now),
		UploadElapsedMs:     t.upload.elapsed(now).Milliseconds(),
		ElapsedMs:           elapsed.Milliseconds(),
		Failure:             t.failure,
	}
}

func (t *bandwidthTask) markTerminal(state string, failure string, now time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state != "running" {
		return
	}
	t.download.finish(now)
	t.upload.finish(now)
	t.state = state
	t.phase = "done"
	t.failure = failure
	t.endedAt = now
}

type bandwidthTaskManager struct {
	mu     sync.Mutex
	seq    uint64
	order  []string
	tasks  map[string]*bandwidthTask
	active map[string]*bandwidthTask
}

func newBandwidthTaskManager() *bandwidthTaskManager {
	return &bandwidthTaskManager{
		tasks:  make(map[string]*bandwidthTask),
		active: make(map[string]*bandwidthTask),
	}
}

var defaultBandwidthManager = newBandwidthTaskManager()

func handleBandwidth(action, data string) string {
	m := defaultBandwidthManager
	switch action {
	case "start":
		var params BandwidthTestParams
		if json.Unmarshal([]byte(data), &params) == nil {
			if !applyLock.TryLock() {
				return encodeBandwidthSnapshot(bandwidthFailureSnapshot("", "", "error", "busy"))
			}
			defer applyLock.Unlock()
			id := params.Identity
			if activeRuntimeIdentity.validate(id.RuntimeToken, id.ProfileID, id.ConfigVersion, id.ConfigRevision) != nil {
				return encodeBandwidthSnapshot(bandwidthFailureSnapshot("", "", "cancelled", "cancelled"))
			}
			return encodeBandwidthSnapshot(m.Start(tunnel.Proxies(), tunnel.Providers(), params))
		}
	case "cancel":
		if strings.TrimSpace(data) != "" {
			m.Cancel(data)
		}
		return encodeBandwidthSnapshot(m.Query(data))
	case "query":
		return encodeBandwidthSnapshot(m.Query(data))
	}
	return encodeBandwidthSnapshot(bandwidthFailureSnapshot("", "", "error", "invalid"))
}

func encodeBandwidthSnapshot(snap BandwidthTestSnapshot) string {
	raw, err := json.Marshal(snap)
	if err != nil {
		return `{"taskId":"","state":"error","phase":"done","failure":"other"}`
	}
	return string(raw)
}

func bandwidthFailureSnapshot(proxyName, groupName, state, failure string) BandwidthTestSnapshot {
	return BandwidthTestSnapshot{
		TaskID:    "",
		State:     state,
		Phase:     "done",
		ProxyName: proxyName,
		GroupName: groupName,
		Failure:   failure,
	}
}

func (m *bandwidthTaskManager) Start(
	proxies map[string]C.Proxy,
	providers map[string]P.ProxyProvider,
	params BandwidthTestParams,
) BandwidthTestSnapshot {
	normalized, dlURL, ulURL, invalidReason := normalizeBandwidthParams(params)
	if invalidReason != "" {
		return bandwidthFailureSnapshot(normalized.ProxyName, normalized.GroupName, "error", invalidReason)
	}
	proxy, lookupReason := lookupProxyForGroup(proxies, providers, normalized.GroupName, normalized.ProxyName)
	if proxy == nil {
		return bandwidthFailureSnapshot(normalized.ProxyName, normalized.GroupName, "error", lookupReason)
	}
	dlMeta, err := urlToTargetMetadata(dlURL)
	if err != nil {
		return bandwidthFailureSnapshot(normalized.ProxyName, normalized.GroupName, "error", "invalid")
	}
	proxy, reason := pinProbeExit(proxy, &dlMeta)
	if reason != "" {
		return bandwidthFailureSnapshot(normalized.ProxyName, normalized.GroupName, "error", reason)
	}

	now := time.Now()
	ctx, cancel := context.WithCancel(context.Background())

	m.mu.Lock()
	if len(m.active) > 0 {
		m.mu.Unlock()
		cancel()
		return bandwidthFailureSnapshot(normalized.ProxyName, normalized.GroupName, "error", "busy")
	}
	m.seq++
	id := fmt.Sprintf("bw-%d", m.seq)
	task := &bandwidthTask{
		id:                  id,
		proxyName:           normalized.ProxyName,
		groupName:           normalized.GroupName,
		state:               "running",
		phase:               "connecting",
		failure:             "ok",
		startedAt:           now,
		downloadTargetBytes: normalized.DownloadBytes,
		uploadTargetBytes:   normalized.UploadBytes,
		cancel:              cancel,
	}
	m.tasks[id] = task
	m.active[id] = task
	m.order = append(m.order, id)
	m.pruneLocked()
	m.mu.Unlock()

	go m.execute(ctx, task, proxy, normalized, dlURL, ulURL)
	return task.snapshot(now)
}

func (m *bandwidthTaskManager) pruneLocked() {
	for len(m.order) > bandwidthMaxHistoryTasks {
		oldest := m.order[0]
		if _, running := m.active[oldest]; running {
			break
		}
		m.order = m.order[1:]
		delete(m.tasks, oldest)
	}
}

func (m *bandwidthTaskManager) Query(taskID string) BandwidthTestSnapshot {
	trimmed := strings.TrimSpace(taskID)
	m.mu.Lock()
	task := m.tasks[trimmed]
	m.mu.Unlock()
	if task == nil {
		return BandwidthTestSnapshot{
			TaskID:  trimmed,
			State:   "error",
			Phase:   "done",
			Failure: "missing",
		}
	}
	return task.snapshot(time.Now())
}

func (m *bandwidthTaskManager) Cancel(taskID string) bool {
	trimmed := strings.TrimSpace(taskID)
	now := time.Now()
	var targets []*bandwidthTask
	m.mu.Lock()
	if trimmed == "" {
		for id, task := range m.active {
			targets = append(targets, task)
			delete(m.active, id)
		}
	} else if task, ok := m.active[trimmed]; ok {
		targets = append(targets, task)
		delete(m.active, trimmed)
	}
	m.mu.Unlock()

	for _, task := range targets {
		task.markTerminal("cancelled", "cancelled", now)
		if task.cancel != nil {
			task.cancel()
		}
	}
	return len(targets) > 0
}

func buildProxiedHTTPClient(proxy C.Proxy, handshake time.Duration, dialCtx context.Context) (*http.Client, error) {
	tlsConfig, err := ca.GetTLSConfig(ca.Option{})
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _ string, addr string) (net.Conn, error) {
			var meta C.Metadata
			if err := meta.SetRemoteAddress(addr); err != nil {
				return nil, err
			}
			meta.NetWork = C.TCP
			// The HTTP transport detaches its dial from request cancellation.
			// A dedicated, single-request client can use the original deadline.
			if dialCtx != nil {
				ctx = dialCtx
			}
			return proxy.DialContext(ctx, &meta)
		},
		DisableCompression:    true,
		DisableKeepAlives:     true,
		TLSHandshakeTimeout:   handshake,
		ExpectContinueTimeout: 1 * time.Second,
		TLSClientConfig:       tlsConfig,
	}
	return &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, nil
}

func buildProxiedBandwidthClient(proxy C.Proxy) (*http.Client, error) {
	client, err := buildProxiedHTTPClient(proxy, 10*time.Second, nil)
	if err != nil {
		return nil, err
	}
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if via[0].Method != http.MethodGet {
			return http.ErrUseLastResponse
		}
		if len(via) >= bandwidthMaxRedirects {
			return fmt.Errorf("too many redirects")
		}
		if !strings.EqualFold(req.URL.Scheme, "https") {
			return fmt.Errorf("https redirect required")
		}
		return nil
	}
	return client, nil
}

type uploadPayloadReader struct {
	ctx       context.Context
	remaining int64
	started   bool
	onBytes   func(n int64, now time.Time)
	onStart   func(now time.Time)
}

func (r *uploadPayloadReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.remaining <= 0 {
		return 0, io.EOF
	}
	if !r.started {
		r.started = true
		if r.onStart != nil {
			r.onStart(time.Now())
		}
	}
	n := len(p)
	if int64(n) > r.remaining {
		n = int(r.remaining)
	}
	// Deterministic non-zero byte pattern avoids trivial zero-page/RLE distortion.
	for i := 0; i < n; i++ {
		p[i] = byte((i*31 + 17) & 0xff)
	}
	r.remaining -= int64(n)
	if r.onBytes != nil {
		r.onBytes(int64(n), time.Now())
	}
	return n, nil
}

func classifyBandwidthFailure(err error) (string, string) {
	if err == nil {
		return "done", "ok"
	}
	if errors.Is(err, context.Canceled) {
		return "cancelled", "cancelled"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout", "timeout"
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "direct_not_allowed") {
		return "error", "direct_not_allowed"
	}
	if strings.Contains(msg, "http_status") {
		return "error", "http"
	}
	cat := probeFailure(err)
	if cat == "timeout" {
		return "timeout", "timeout"
	}
	if cat == "cancelled" {
		return "cancelled", "cancelled"
	}
	return "error", cat
}

func (m *bandwidthTaskManager) execute(
	parentCtx context.Context,
	task *bandwidthTask,
	proxy C.Proxy,
	params BandwidthTestParams,
	dlURL *url.URL,
	ulURL *url.URL,
) {
	defer func() {
		if task.cancel != nil {
			task.cancel()
		}
		m.mu.Lock()
		delete(m.active, task.id)
		m.pruneLocked()
		m.mu.Unlock()
	}()

	client, err := buildProxiedBandwidthClient(proxy)
	if err != nil {
		state, failure := classifyBandwidthFailure(err)
		task.markTerminal(state, failure, time.Now())
		return
	}
	defer client.CloseIdleConnections()

	phaseTimeout := time.Duration(params.TimeoutMs) * time.Millisecond

	// Phase 1: Download
	if err := runDownloadPhase(parentCtx, client, task, dlURL.String(), params.DownloadBytes, phaseTimeout); err != nil {
		state, failure := classifyBandwidthFailure(err)
		task.markTerminal(state, failure, time.Now())
		return
	}

	// Phase 2: Optional upload
	if params.UploadBytes > 0 && ulURL != nil {
		if err := runUploadPhase(parentCtx, client, task, ulURL.String(), params.UploadBytes, phaseTimeout); err != nil {
			state, failure := classifyBandwidthFailure(err)
			task.markTerminal(state, failure, time.Now())
			return
		}
	}

	task.markTerminal("done", "ok", time.Now())
}

func runDownloadPhase(
	parentCtx context.Context,
	client *http.Client,
	task *bandwidthTask,
	targetURL string,
	targetBytes int64,
	timeout time.Duration,
) error {
	ctx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Cache-Control", "no-store")
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("User-Agent", "ClashBorbo-SpeedTest/1.0")

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("http_status_%d", resp.StatusCode)
	}

	task.mu.Lock()
	if task.state != "running" {
		task.mu.Unlock()
		return context.Canceled
	}
	task.phase = "download"
	if resp.ContentLength > 0 && resp.ContentLength < targetBytes {
		task.downloadTargetBytes = resp.ContentLength
	}
	task.download.start(time.Now())
	task.mu.Unlock()

	buf := make([]byte, bandwidthChunkBytes)
	var total int64
	for total < targetBytes {
		if err := ctx.Err(); err != nil {
			return err
		}
		want := len(buf)
		if rem := targetBytes - total; rem < int64(want) {
			want = int(rem)
		}
		n, readErr := resp.Body.Read(buf[:want])
		if n > 0 {
			total += int64(n)
			now := time.Now()
			task.mu.Lock()
			if task.state == "running" {
				task.download.add(int64(n), now)
			}
			task.mu.Unlock()
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			// If parent cancelled or phase timed out, prefer ctx error.
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			return readErr
		}
	}

	now := time.Now()
	task.mu.Lock()
	task.download.finish(now)
	task.mu.Unlock()

	if total < minValidDownloadBytes {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func runUploadPhase(
	parentCtx context.Context,
	client *http.Client,
	task *bandwidthTask,
	targetURL string,
	targetBytes int64,
	timeout time.Duration,
) error {
	ctx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()

	task.mu.Lock()
	if task.state != "running" {
		task.mu.Unlock()
		return context.Canceled
	}
	task.phase = "upload"
	task.mu.Unlock()

	reader := &uploadPayloadReader{
		ctx:       ctx,
		remaining: targetBytes,
		onStart: func(now time.Time) {
			task.mu.Lock()
			if task.state == "running" {
				task.upload.start(now)
			}
			task.mu.Unlock()
		},
		onBytes: func(n int64, now time.Time) {
			task.mu.Lock()
			if task.state == "running" {
				task.upload.add(n, now)
			}
			task.mu.Unlock()
		},
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, reader)
	if err != nil {
		return err
	}
	req.ContentLength = targetBytes
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Cache-Control", "no-store")
	req.Header.Set("User-Agent", "ClashBorbo-SpeedTest/1.0")

	resp, err := client.Do(req)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		return err
	}
	_, err = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
	_ = resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("http_status_%d", resp.StatusCode)
	}

	now := time.Now()
	task.mu.Lock()
	if task.upload.bytes != targetBytes || err != nil {
		task.mu.Unlock()
		return io.ErrUnexpectedEOF
	}
	task.upload.finish(now)
	task.mu.Unlock()
	return nil
}
