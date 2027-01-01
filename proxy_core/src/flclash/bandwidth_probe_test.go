package main

import (
	"encoding/json"
	"encoding/pem"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/adapter/outboundgroup"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
	P "github.com/metacubex/mihomo/constant/provider"
)

func startLocalSocks5Proxy(t *testing.T, targetAddr string, proxiedHits *atomic.Int32) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				// SOCKS5 greeting
				hdr := make([]byte, 2)
				if _, err := io.ReadFull(c, hdr); err != nil || hdr[0] != 5 {
					return
				}
				methods := make([]byte, hdr[1])
				if _, err := io.ReadFull(c, methods); err != nil {
					return
				}
				if _, err := c.Write([]byte{5, 0}); err != nil {
					return
				}
				// SOCKS5 CONNECT request
				req := make([]byte, 4)
				if _, err := io.ReadFull(c, req); err != nil || req[0] != 5 || req[1] != 1 {
					return
				}
				switch req[3] {
				case 1:
					if _, err := io.ReadFull(c, make([]byte, 4)); err != nil {
						return
					}
				case 3:
					lenBuf := make([]byte, 1)
					if _, err := io.ReadFull(c, lenBuf); err != nil {
						return
					}
					if _, err := io.ReadFull(c, make([]byte, lenBuf[0])); err != nil {
						return
					}
				case 4:
					if _, err := io.ReadFull(c, make([]byte, 16)); err != nil {
						return
					}
				default:
					return
				}
				if _, err := io.ReadFull(c, make([]byte, 2)); err != nil {
					return
				}
				upstream, err := net.DialTimeout("tcp4", targetAddr, 2*time.Second)
				if err != nil {
					return
				}
				defer upstream.Close()
				proxiedHits.Add(1)
				if _, err := c.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 0}); err != nil {
					return
				}
				done := make(chan struct{})
				go func() {
					_, _ = io.Copy(upstream, c)
					_ = upstream.Close()
					close(done)
				}()
				_, _ = io.Copy(c, upstream)
				_ = c.Close()
				<-done
			}(conn)
		}
	}()
	_, portStr, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	return port
}

func waitForBandwidthDone(t *testing.T, mgr *bandwidthTaskManager, taskID string, deadline time.Duration) BandwidthTestSnapshot {
	t.Helper()
	end := time.Now().Add(deadline)
	for time.Now().Before(end) {
		snap := mgr.Query(taskID)
		if snap.State != "running" {
			return snap
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("bandwidth task %s did not finish within %s", taskID, deadline)
	return BandwidthTestSnapshot{}
}

func TestBandwidthProbeDownloadUploadAndCancelThroughProxy(t *testing.T) {
	var uploadedBytes atomic.Int64
	blockSlow := make(chan struct{})

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/down":
			chunk := make([]byte, 64*1024)
			for i := range chunk {
				chunk[i] = byte(i & 0xff)
			}
			w.Header().Set("Content-Length", strconv.Itoa(512*1024))
			w.WriteHeader(http.StatusOK)
			for i := 0; i < 8; i++ {
				if _, err := w.Write(chunk); err != nil {
					return
				}
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				time.Sleep(5 * time.Millisecond)
			}
		case "/up":
			n, _ := io.Copy(io.Discard, r.Body)
			uploadedBytes.Add(n)
			w.WriteHeader(http.StatusOK)
		case "/missing":
			// Read the POST before replying so an early socket close cannot race the 404.
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusNotFound)
		case "/slow":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(make([]byte, 4096))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-blockSlow:
			case <-r.Context().Done():
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	defer close(blockSlow)

	if err := ca.AddCertificate(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))); err != nil {
		t.Fatal(err)
	}
	defer ca.ResetCertificate()

	var proxiedHits atomic.Int32
	socksPort := startLocalSocks5Proxy(t, server.Listener.Addr().String(), &proxiedHits)

	socksProxy, err := adapter.ParseProxy(map[string]any{
		"name":   "HK-01",
		"type":   "socks5",
		"server": "127.0.0.1",
		"port":   socksPort,
	})
	if err != nil {
		t.Fatal(err)
	}
	directProxy, err := adapter.ParseProxy(map[string]any{"name": "DIRECT", "type": "direct"})
	if err != nil {
		t.Fatal(err)
	}
	rejectProxy, err := adapter.ParseProxy(map[string]any{"name": "REJECT", "type": "reject"})
	if err != nil {
		t.Fatal(err)
	}
	selector := func(name string, members ...C.Proxy) C.Proxy {
		g, err := outboundgroup.NewSelector(outboundgroup.GroupCommonOption{Name: name}, outboundgroup.SelectorOption{}, rejectProxy, []P.ProxyProvider{&stubProxyProvider{name: name, proxies: members}})
		if err != nil {
			t.Fatal(err)
		}
		return adapter.NewProxy(g)
	}
	selectorWithDirect := selector("DirectGroup", directProxy, socksProxy)
	selectorWithProxy := selector("ProxyGroup", socksProxy, directProxy)

	proxies := map[string]C.Proxy{
		"HK-01":       socksProxy,
		"DIRECT":      directProxy,
		"REJECT":      rejectProxy,
		"DirectGroup": selectorWithDirect,
		"ProxyGroup":  selectorWithProxy,
	}
	providers := map[string]P.ProxyProvider{}

	t.Run("rejects direct and reject policies and groups currently pointing to direct", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		for _, target := range []string{"DIRECT", "REJECT", "DirectGroup"} {
			snap := mgr.Start(proxies, providers, BandwidthTestParams{
				ProxyName:     target,
				DownloadURL:   server.URL + "/down",
				DownloadBytes: 512 * 1024,
				TimeoutMs:     5000,
			})
			if snap.State != "error" || snap.Failure != "direct_not_allowed" {
				t.Fatalf("target %s: expected direct_not_allowed error, got %+v", target, snap)
			}
		}
		if proxiedHits.Load() != 0 {
			t.Fatalf("direct/reject targets must not dial proxy, hits=%d", proxiedHits.Load())
		}
	})

	t.Run("rejects non-HTTPS download or upload URLs", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		snap := mgr.Start(proxies, providers, BandwidthTestParams{
			ProxyName:     "HK-01",
			DownloadURL:   "http://speed.cloudflare.com/__down?bytes=1048576",
			DownloadBytes: 512 * 1024,
		})
		if snap.State != "error" || snap.Failure != "invalid" {
			t.Fatalf("expected invalid for http download url, got %+v", snap)
		}
		snap = mgr.Start(proxies, providers, BandwidthTestParams{
			ProxyName:     "HK-01",
			DownloadURL:   server.URL + "/down",
			UploadURL:     "http://speed.cloudflare.com/__up",
			DownloadBytes: 512 * 1024,
			UploadBytes:   256 * 1024,
		})
		if snap.State != "error" || snap.Failure != "invalid" {
			t.Fatalf("expected invalid for http upload url, got %+v", snap)
		}
	})

	t.Run("measures download and upload through proxy adapter without direct bypass", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		beforeHits := proxiedHits.Load()
		beforeUploaded := uploadedBytes.Load()
		startSnap := mgr.Start(proxies, providers, BandwidthTestParams{
			GroupName:     "ProxyGroup",
			ProxyName:     "HK-01",
			DownloadURL:   server.URL + "/down",
			UploadURL:     server.URL + "/up",
			DownloadBytes: 512 * 1024,
			UploadBytes:   256 * 1024,
			TimeoutMs:     10000,
		})
		if startSnap.TaskID == "" || startSnap.State != "running" {
			t.Fatalf("unexpected start snapshot: %+v", startSnap)
		}
		doneSnap := waitForBandwidthDone(t, mgr, startSnap.TaskID, 8*time.Second)
		if doneSnap.State != "done" || doneSnap.Failure != "ok" {
			t.Fatalf("expected done/ok, got %+v", doneSnap)
		}
		if doneSnap.DownloadBytes != 512*1024 {
			t.Fatalf("expected 512KiB download, got %d", doneSnap.DownloadBytes)
		}
		if doneSnap.DownloadAvgMbps <= 0 {
			t.Fatalf("expected positive download Mbps, got %v", doneSnap.DownloadAvgMbps)
		}
		if doneSnap.UploadBytes != 256*1024 || uploadedBytes.Load()-beforeUploaded != 256*1024 {
			t.Fatalf("expected 256KiB upload, snap=%d server=%d", doneSnap.UploadBytes, uploadedBytes.Load()-beforeUploaded)
		}
		if doneSnap.UploadAvgMbps <= 0 {
			t.Fatalf("expected positive upload Mbps, got %v", doneSnap.UploadAvgMbps)
		}
		// Must have dialed through the local SOCKS5 proxy at least twice (download + upload).
		if proxiedHits.Load()-beforeHits < 2 {
			t.Fatalf("expected >= 2 proxied connections, got %d", proxiedHits.Load()-beforeHits)
		}
	})

	t.Run("measures policy group directly when group selects a real proxy", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		startSnap := mgr.Start(proxies, providers, BandwidthTestParams{
			ProxyName:     "ProxyGroup",
			DownloadURL:   server.URL + "/down",
			DownloadBytes: 512 * 1024,
			TimeoutMs:     8000,
		})
		doneSnap := waitForBandwidthDone(t, mgr, startSnap.TaskID, 8*time.Second)
		if doneSnap.State != "done" || doneSnap.DownloadBytes != 512*1024 || doneSnap.DownloadAvgMbps <= 0 {
			t.Fatalf("unexpected group test result: %+v", doneSnap)
		}
	})

	t.Run("cancellation aborts in-flight stream immediately", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		startSnap := mgr.Start(proxies, providers, BandwidthTestParams{
			ProxyName:     "HK-01",
			DownloadURL:   server.URL + "/slow",
			DownloadBytes: 1024 * 1024,
			TimeoutMs:     15000,
		})
		if other := mgr.Start(proxies, providers, BandwidthTestParams{ProxyName: "HK-01", DownloadURL: server.URL + "/down"}); other.Failure != "busy" {
			t.Fatalf("second probe started: %+v", other)
		}
		time.Sleep(80 * time.Millisecond)
		if ok := mgr.Cancel(startSnap.TaskID); !ok {
			t.Fatalf("expected Cancel to return true")
		}
		after := mgr.Query(startSnap.TaskID)
		if after.State != "cancelled" || after.Failure != "cancelled" {
			t.Fatalf("expected cancelled snapshot, got %+v", after)
		}
	})

	t.Run("failed upload preserves download result", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		snap := mgr.Start(proxies, providers, BandwidthTestParams{ProxyName: "HK-01", DownloadURL: server.URL + "/down", DownloadBytes: 256 * 1024, UploadURL: server.URL + "/missing", UploadBytes: 128 * 1024})
		final := waitForBandwidthDone(t, mgr, snap.TaskID, 8*time.Second)
		if final.State != "error" || final.Failure != "http" || final.DownloadAvgMbps <= 0 || final.DownloadBytes != 256*1024 {
			t.Fatalf("unexpected partial result: %+v", final)
		}
	})

	t.Run("timeout surfaces explicit timeout state", func(t *testing.T) {
		mgr := newBandwidthTaskManager()
		startSnap := mgr.Start(proxies, providers, BandwidthTestParams{
			ProxyName:     "HK-01",
			DownloadURL:   server.URL + "/slow",
			DownloadBytes: 1024 * 1024,
			TimeoutMs:     3000,
		})
		doneSnap := waitForBandwidthDone(t, mgr, startSnap.TaskID, 6*time.Second)
		if doneSnap.State != "timeout" || doneSnap.Failure != "timeout" {
			t.Fatalf("expected timeout snapshot, got %+v", doneSnap)
		}
	})
}

func TestBandwidthMeterWindowAndRateMath(t *testing.T) {
	var m bandwidthMeter
	t0 := time.Unix(1000, 0)
	m.start(t0)
	// 1,250,000 bytes in 1 second == 10.00 Mbps
	m.add(1_250_000, t0.Add(time.Second))
	if got := m.avgMbps(t0.Add(time.Second)); got != 10.0 {
		t.Fatalf("expected 10.0 Mbps, got %v", got)
	}
	// Burst 2,500,000 bytes in next 0.5s == 40.00 Mbps instantaneous window
	m.add(2_500_000, t0.Add(1500*time.Millisecond))
	cur := m.currentMbps(t0.Add(1500 * time.Millisecond))
	if cur < 39.5 || cur > 40.5 {
		t.Fatalf("expected ~40.0 Mbps current rate, got %v", cur)
	}
	// Overall average: 3,750,000 bytes in 1.5s == 20.00 Mbps
	m.finish(t0.Add(1500 * time.Millisecond))
	if avg := m.avgMbps(t0.Add(2 * time.Second)); avg != 20.0 {
		t.Fatalf("expected final 20.0 Mbps, got %v", avg)
	}
}

func TestBandwidthLimitsAndWindow(t *testing.T) {
	params, down, up, reason := normalizeBandwidthParams(BandwidthTestParams{ProxyName: "test", DownloadBytes: 200 << 20, TimeoutMs: 120000})
	if reason != "" || down.Query().Get("bytes") != "104857600" || params.DownloadBytes != 100<<20 || up != nil || params.TimeoutMs != 60000 {
		t.Fatalf("wrong limits: %+v", params)
	}
	var m bandwidthMeter
	start := time.Unix(2000, 0)
	m.start(start)
	for i := 1; i <= 50000; i++ {
		m.add(100, start.Add(time.Duration(i)*time.Microsecond))
	}
	if len(m.samples) > 5 || m.currentMbps(start.Add(time.Second)) != 0 {
		t.Fatalf("stalled meter: %+v", m)
	}
}

func TestBandwidthPinsSelectedExit(t *testing.T) {
	leaf, err := adapter.ParseProxy(map[string]any{"name": "A", "type": "socks5", "server": "127.0.0.1", "port": 1234})
	if err != nil {
		t.Fatal(err)
	}
	direct, err := adapter.ParseProxy(map[string]any{"name": "DIRECT", "type": "direct"})
	if err != nil {
		t.Fatal(err)
	}
	sel, err := outboundgroup.NewSelector(outboundgroup.GroupCommonOption{Name: "G"}, outboundgroup.SelectorOption{}, direct, []P.ProxyProvider{&stubProxyProvider{name: "p", proxies: []C.Proxy{leaf, direct}}})
	if err != nil {
		t.Fatal(err)
	}
	group := adapter.NewProxy(sel)
	exit, reason := bandwidthExit(group, &C.Metadata{})
	if err := sel.Set("DIRECT"); err != nil {
		t.Fatal(err)
	}
	if reason != "" || exit != leaf {
		t.Fatalf("unexpected exit: %v %s", exit, reason)
	}
	if _, reason := bandwidthExit(group, &C.Metadata{}); reason != "direct_not_allowed" {
		t.Fatal(reason)
	}
}

func TestBandwidthRPCRejectsUnboundRequest(t *testing.T) {
	for _, tc := range []struct{ action, data, failure string }{
		{"start", `{"proxy-name":"A"}`, "cancelled"},
		{"start", "{", "invalid"},
		{"query", "unknown", "missing"},
		{"cancel", "", "missing"},
	} {
		var snap BandwidthTestSnapshot
		if err := json.Unmarshal([]byte(handleBandwidth(tc.action, tc.data)), &snap); err != nil || snap.Failure != tc.failure || snap.State == "running" {
			t.Fatalf("action %s got %+v, %v", tc.action, snap, err)
		}
	}
}
