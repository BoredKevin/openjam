package tunnel

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestDownloadURLMatrix(t *testing.T) {
	for _, tc := range []struct {
		goos   string
		goarch string
		wantOK bool
	}{
		{"windows", "amd64", true},
		{"linux", "amd64", true},
		{"linux", "arm64", true},
		{"darwin", "arm64", true},
		{"plan9", "arm", false},
	} {
		url, err := DownloadURL(tc.goos, tc.goarch)
		if tc.wantOK && (err != nil || url == "") {
			t.Fatalf("%s/%s: expected URL, got err=%v", tc.goos, tc.goarch, err)
		}
		if !tc.wantOK && err == nil {
			t.Fatalf("%s/%s: expected error", tc.goos, tc.goarch)
		}
	}
}

func TestBrokerRetryOnHealthPropagation(t *testing.T) {
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n == 1 {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"error":"Tunnel health check failed"}`))
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code":         "482915",
			"revokeToken":  "rev-123",
			"expiresInSec": 7200,
		})
	}))
	defer srv.Close()

	// Speed up test backoff.
	orig := brokerRetryDelays
	brokerRetryDelays = []time.Duration{time.Millisecond}
	defer func() { brokerRetryDelays = orig }()

	m := NewManager(8000, srv.URL, t.TempDir(), nil)
	reg, err := m.registerWithBroker(context.Background(), "https://abc-123.trycloudflare.com")
	if err != nil {
		t.Fatalf("expected registration success after retry, got %v", err)
	}
	if reg.Code != "482915" || reg.RevokeToken != "rev-123" || attempts.Load() != 2 {
		t.Fatalf("unexpected registration result: %+v attempts=%d", reg, attempts.Load())
	}
}

func TestWaitForPropagationSucceedsAfterTransientFailures(t *testing.T) {
	var probes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/health" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if probes.Add(1) < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"app":"openjam","ok":true}`))
	}))
	defer srv.Close()

	origTimeout, origInterval := propagationTimeout, propagationInterval
	propagationTimeout = 2 * time.Second
	propagationInterval = 10 * time.Millisecond
	defer func() {
		propagationTimeout = origTimeout
		propagationInterval = origInterval
	}()

	m := NewManager(8000, "https://jam.bkev.in", t.TempDir(), nil)
	m.probeClient = srv.Client()

	if err := m.waitForPropagation(context.Background(), srv.URL); err != nil {
		t.Fatalf("expected propagation to succeed, got %v", err)
	}
	if probes.Load() != 3 {
		t.Fatalf("expected 3 probes, got %d", probes.Load())
	}
}
