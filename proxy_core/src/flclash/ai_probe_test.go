package main

import (
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/metacubex/mihomo/adapter"
	"github.com/metacubex/mihomo/component/ca"
)

func TestAIVerdicts(t *testing.T) {
	for _, tc := range []struct {
		name       string
		code       int
		body, want string
	}{
		{"OpenAI API", 401, "", "key"}, {"OpenAI API", 403, "unsupported_country", "region"},
		{"OpenAI API", 403, "blocked", "unknown"}, {"OpenAI API", 200, "", "unknown"},
		{"Anthropic API", 401, "", "key"}, {"Anthropic API", 403, "unsupported_country", "denied"},
		{"Gemini API", 400, "User location is not supported", "region"},
		{"Gemini API", 400, "invalid", "unknown"}, {"Gemini API", 401, "", "unknown"},
		{"Gemini API", 403, "User location is not supported", "unknown"},
		{"Claude", 200, "<html>", "unknown"}, {"ChatGPT", 200, "ip=192.0.2.1\nloc=US\nwarp=off", "trace"},
		{"Grok", 403, "ip=192.0.2.1\nloc=US", "unknown"},
	} {
		if got := parseAI(tc.name, tc.code, tc.body); got.Verdict != tc.want {
			t.Errorf("%+v got %+v", tc, got)
		}
	}
}

func TestAIExit(t *testing.T) {
	if parseAI("ipwho", 429, `{"ip":"192.0.2.1"}`).IP != "" {
		t.Fatal("rate limited")
	}
	g := parseAI("ipwho", 200, `{"ip":"192.0.2.1","country_code":"US","connection":{"asn":123,"isp":"test"}}`)
	if g.ASN != "123" || g.ISP != "test" || g.Loc != "US" {
		t.Fatal(g)
	}
	q := parseAI("ipquery", 200, `{"ip":"192.0.2.2","location":{"country_code":"JP"},"isp":{"asn":"AS456"},"risk":{"is_datacenter":true,"is_vpn":false,"risk_score":0}}`)
	if q.Loc != "JP" || q.ASN != "AS456" || q.Risk == nil || !*q.Risk.Datacenter || *q.Risk.VPN || q.Risk.Proxy != nil || *q.Risk.Score != 0 {
		t.Fatal(q)
	}
	if parseAI("checkip", 200, "2001:db8::1\n").IP != "2001:db8::1" {
		t.Fatal("fallback")
	}
}

func decodeAI(t *testing.T, raw string) aiSnapshot {
	t.Helper()
	var s aiSnapshot
	if err := json.Unmarshal([]byte(raw), &s); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestAIGuards(t *testing.T) {
	if decodeAI(t, handleAIProbe("start", "{}")).State != "cancelled" {
		t.Fatal("identity")
	}
	applyLock.Lock()
	defer applyLock.Unlock()
	if decodeAI(t, handleAIProbe("start", "{}")).Failure != "busy" {
		t.Fatal("apply")
	}
}

func TestAIThroughProxy(t *testing.T) {
	slow := make(chan struct{})
	cancelled := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error(r.Method)
		}
		switch r.URL.Path {
		case "/slow":
			close(slow)
			<-r.Context().Done()
			close(cancelled)
		case "/trace":
			fmt.Fprint(w, "ip=192.0.2.1\nloc=JP\nwarp=off")
		case "/redirect":
			http.Redirect(w, r, "/trace", 302)
		case "/limit":
			w.WriteHeader(403)
			fmt.Fprint(w, strings.Repeat("x", 16<<10)+"unsupported_country")
		case "/geo":
			fmt.Fprint(w, `{"ip":"192.0.2.1"}`)
		default:
			t.Error("unexpected request")
		}
	}))
	defer server.Close()
	if err := ca.AddCertificate(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))); err != nil {
		t.Fatal(err)
	}
	defer ca.ResetCertificate()
	var hits atomic.Int32
	port := startLocalSocks5Proxy(t, server.Listener.Addr().String(), &hits)
	proxy, err := adapter.ParseProxy(map[string]any{"name": "node", "type": "socks5", "server": "127.0.0.1", "port": port})
	if err != nil {
		t.Fatal(err)
	}
	var m aiManager
	defer m.cancelAll()
	targets := []aiTarget{{"ipwho", server.URL + "/geo"}, {"Claude", server.URL + "/trace"}, {"Grok", server.URL + "/redirect"}, {"OpenAI API", server.URL + "/limit"}, {"ChatGPT", server.URL + "/slow"}, {"checkip", server.URL + "/fallback"}}
	s := decodeAI(t, m.start(proxy, targets))
	if s.Leaf != "node" || decodeAI(t, m.start(proxy, targets)).Failure != "busy" {
		t.Fatal(s)
	}
	select {
	case <-slow:
	case <-time.After(3 * time.Second):
		t.Fatal("no slow request")
	}
	for until := time.Now().Add(3 * time.Second); time.Now().Before(until); {
		s = decodeAI(t, m.snapshot(s.ID, false))
		if s.Results[1].IP != "" && s.Results[2].Status > 0 && s.Results[3].Status > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if s.State != "running" || s.Results[1].Loc != "JP" || s.Results[1].Warp != "off" || s.Results[2].Status != 302 || s.Results[3].Verdict != "unknown" || hits.Load() != 5 {
		t.Fatal(s, hits.Load())
	}
	if decodeAI(t, m.snapshot(s.ID, true)).State != "cancelled" {
		t.Fatal("cancel")
	}
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("connection not closed")
	}
	for range 32 {
		next := decodeAI(t, m.start(proxy, []aiTarget{{"Claude", "http://invalid"}}))
		if next.Failure != "invalid" {
			t.Fatal(next)
		}
		next = decodeAI(t, m.start(proxy, []aiTarget{{"Claude", server.URL + "/trace"}}))
		m.snapshot(next.ID, true)
	}
	if decodeAI(t, m.snapshot(s.ID, false)).Failure != "missing" {
		t.Fatal("history")
	}
}
