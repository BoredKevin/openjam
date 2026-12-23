package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/BoredKevin/openjam/internal/core"
	"github.com/coder/websocket"
)

func newTestServer(t *testing.T) (*Server, *core.RoomState, *httptest.Server) {
	t.Helper()
	dir := t.TempDir()
	state := core.NewRoomState(core.Options{
		RoomName:     "Unit Test Room",
		HostPin:      "2468",
		BansPath:     dir + "/bans.json",
		SettingsPath: dir + "/settings.json",
	})
	srv := New(Config{State: state})
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return srv, state, ts
}

func doJSON(t *testing.T, method, url, token string, body any) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("new req: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do req: %v", err)
	}
	return resp
}

func TestHealthJoinQueueLockedAndWS4401(t *testing.T) {
	_, state, ts := newTestServer(t)

	// Health endpoint returns app=openjam.
	resp := doJSON(t, http.MethodGet, ts.URL+"/api/health", "", nil)
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200 health, got %d", resp.StatusCode)
	}

	// Join as guest.
	jResp := doJSON(t, http.MethodPost, ts.URL+"/api/join", "", map[string]string{
		"displayName": "Alice",
		"deviceId":    "dev-alice",
	})
	var jData struct {
		Member core.Member `json:"member"`
		Token  string      `json:"token"`
	}
	_ = json.NewDecoder(jResp.Body).Decode(&jData)
	_ = jResp.Body.Close()
	if jResp.StatusCode != 200 || jData.Token == "" {
		t.Fatalf("join failed: status=%d", jResp.StatusCode)
	}

	// Verify host PIN.
	hResp := doJSON(t, http.MethodPost, ts.URL+"/api/host/verify", jData.Token, map[string]string{
		"pin": "2468",
	})
	var hData struct {
		Token string `json:"token"`
	}
	_ = json.NewDecoder(hResp.Body).Decode(&hData)
	_ = hResp.Body.Close()
	if hResp.StatusCode != 200 || hData.Token == "" {
		t.Fatalf("host verify failed: status=%d", hResp.StatusCode)
	}

	// Add track and lock it; deleting locked track must return 409 even for host.
	qResp := doJSON(t, http.MethodPost, ts.URL+"/api/queue", hData.Token, map[string]any{
		"trackUri": "spotify:track:locked1",
		"title":    "Locked Track",
	})
	var qData struct {
		Item core.QueueItem `json:"item"`
	}
	_ = json.NewDecoder(qResp.Body).Decode(&qData)
	_ = qResp.Body.Close()
	if qResp.StatusCode != 201 {
		t.Fatalf("expected 201 queue add, got %d", qResp.StatusCode)
	}
	state.MarkItemLocked(qData.Item.ID, float64(time.Now().Unix()))

	dResp := doJSON(t, http.MethodDelete, ts.URL+"/api/queue/"+qData.Item.ID, hData.Token, nil)
	_ = dResp.Body.Close()
	if dResp.StatusCode != 409 {
		t.Fatalf("expected 409 deleting locked track, got %d", dResp.StatusCode)
	}

	// Clear preserves locked track.
	cResp := doJSON(t, http.MethodDelete, ts.URL+"/api/queue", hData.Token, nil)
	_ = cResp.Body.Close()
	if cResp.StatusCode != 200 {
		t.Fatalf("expected 200 clear, got %d", cResp.StatusCode)
	}
	if _, ok := state.GetQueueItem(qData.Item.ID); !ok {
		t.Fatal("expected locked track to survive clear")
	}

	// Invalid token on WS closes with 4401.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/ws?token=invalid.token"
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial failed: %v", err)
	}
	_, _, readErr := conn.Read(ctx)
	if websocket.CloseStatus(readErr) != websocket.StatusCode(4401) {
		t.Fatalf("expected WS close 4401, got status=%v err=%v", websocket.CloseStatus(readErr), readErr)
	}
}
