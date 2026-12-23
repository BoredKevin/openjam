package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/BoredKevin/openjam/internal/app"
	"github.com/BoredKevin/openjam/internal/core"
	"github.com/BoredKevin/openjam/internal/spotify"
	"github.com/coder/websocket"
)

type mockBackend struct {
	mu      sync.Mutex
	cluster spotify.ClusterSnapshot
	added   []string
	results []spotify.TrackResult
	paused  bool
}

func (m *mockBackend) Connect(_ context.Context, _, _ string) error { return nil }
func (m *mockBackend) Close() error                                 { return nil }
func (m *mockBackend) Search(_ context.Context, q string, _ int) ([]spotify.TrackResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []spotify.TrackResult
	ql := strings.ToLower(q)
	for _, t := range m.results {
		if strings.Contains(strings.ToLower(t.Title), ql) || strings.Contains(strings.ToLower(t.Artist), ql) || ql == "" {
			out = append(out, t)
		}
	}
	return out, nil
}
func (m *mockBackend) ClusterState(_ context.Context) (spotify.ClusterSnapshot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cluster, nil
}
func (m *mockBackend) Play(_ context.Context, uri string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cluster.TrackURI = uri
	m.cluster.IsPlaying = true
	m.paused = false
	return nil
}
func (m *mockBackend) Pause(_ context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cluster.IsPlaying = false
	m.paused = true
	return nil
}
func (m *mockBackend) Resume(_ context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cluster.IsPlaying = true
	m.paused = false
	return nil
}
func (m *mockBackend) Next(_ context.Context) error              { return nil }
func (m *mockBackend) Previous(_ context.Context) error          { return nil }
func (m *mockBackend) Seek(_ context.Context, pos int) error     { m.mu.Lock(); m.cluster.PositionMs = pos; m.mu.Unlock(); return nil }
func (m *mockBackend) Volume(_ context.Context, pct int) error   { m.mu.Lock(); m.cluster.VolumePercent = pct; m.mu.Unlock(); return nil }
func (m *mockBackend) Transfer(_ context.Context, id string) error { m.mu.Lock(); m.cluster.ActiveDeviceID = id; m.mu.Unlock(); return nil }
func (m *mockBackend) QueueAdd(_ context.Context, uri string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.added = append(m.added, uri)
	return nil
}
func (m *mockBackend) AccessToken(_ context.Context) (string, error) { return "mock-access-token", nil }

func doJSON(t *testing.T, client *http.Client, method, url, token string, body any) (int, []byte) {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, url, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data
}

func startMockBroker(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	var mu sync.Mutex
	rooms := map[string]string{}
	mux.HandleFunc("POST /api/register", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TunnelURL string `json:"tunnelUrl"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		code := "AB12CD"
		mu.Lock()
		rooms[code] = body.TunnelURL
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"code": code, "revokeToken": "rev-123"})
	})
	mux.HandleFunc("GET /api/resolve/{code}", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		u, ok := rooms[r.PathValue("code")]
		mu.Unlock()
		if !ok {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"tunnelUrl": u})
	})
	mux.HandleFunc("POST /api/transfer/{code}", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			TunnelURL string `json:"tunnelUrl"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		rooms[r.PathValue("code")] = body.TunnelURL
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	mux.HandleFunc("DELETE /api/register/{code}", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		delete(rooms, r.PathValue("code"))
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func TestOpenJamEndToEnd(t *testing.T) {
	broker := startMockBroker(t)
	nowMs := time.Now().UnixMilli()
	backend := &mockBackend{
		cluster: spotify.ClusterSnapshot{
			ActiveDeviceID:   "dev-1",
			ActiveDeviceName: "Living Room",
			VolumePercent:    75,
			TrackURI:         "spotify:track:current",
			Title:            "Current Song",
			Artist:           "Current Artist",
			DurationMs:       180000,
			PositionMs:       170000, // 10s left -> inside JIT 15s lookahead window
			IsPlaying:        true,
			TimestampMs:      nowMs,
			Devices: []core.Device{
				{ID: "dev-1", Name: "Living Room", Type: "Speaker", IsActive: true, Volume: 75, IsControllable: true},
			},
		},
		results: []spotify.TrackResult{
			{TrackURI: "spotify:track:one", Title: "Alpha", Artist: "Artist A", DurationMs: 200000, IsExplicit: false},
			{TrackURI: "spotify:track:two", Title: "Beta", Artist: "Artist B", DurationMs: 210000, IsExplicit: false},
			{TrackURI: "spotify:track:exp", Title: "Explicit Track", Artist: "Artist E", DurationMs: 190000, IsExplicit: true},
		},
	}

	state := core.NewRoomState(core.Options{RoomName: "E2E Room"})
	state.SetRoomRegistration("AB12CD", "rev-123")
	rt := app.NewRuntime(app.Options{
		Host:      "127.0.0.1",
		Port:      0,
		RoomName:  "E2E Room",
		BrokerURL: broker.URL,
		NoTunnel:  true,
		Backend:   backend,
	}, state)

	port, err := rt.StartServer()
	if err != nil {
		t.Fatalf("StartServer: %v", err)
	}
	t.Cleanup(rt.Stop)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	wsURL := fmt.Sprintf("ws://127.0.0.1:%d/api/ws", port)
	client := &http.Client{Timeout: 5 * time.Second}

	// 1. Health check
	status, body := doJSON(t, client, http.MethodGet, baseURL+"/api/health", "", nil)
	if status != http.StatusOK || !strings.Contains(string(body), `"openjam"`) {
		t.Fatalf("health failed: %d %s", status, body)
	}

	// 2. Host + guest join
	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/join", "", map[string]string{"displayName": "Host", "deviceId": "host-dev"})
	if status != http.StatusOK {
		t.Fatalf("host join failed: %d %s", status, body)
	}
	var hostJoin struct {
		Token  string      `json:"token"`
		Member core.Member `json:"member"`
	}
	_ = json.Unmarshal(body, &hostJoin)

	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/join", "", map[string]string{"displayName": "Guest", "deviceId": "guest-dev"})
	if status != http.StatusOK {
		t.Fatalf("guest join failed: %d %s", status, body)
	}
	var guestJoin struct {
		Token  string      `json:"token"`
		Member core.Member `json:"member"`
	}
	_ = json.Unmarshal(body, &guestJoin)

	// 3. Host PIN verification
	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/host/verify", hostJoin.Token, map[string]string{
		"pin": state.HostPin(),
	})
	if status != http.StatusOK {
		t.Fatalf("host verify failed: %d %s", status, body)
	}
	var verifyResp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(body, &verifyResp)
	hostToken := verifyResp.Token

	// 4. Search via Spotify backend
	status, body = doJSON(t, client, http.MethodGet, baseURL+"/api/search?q=alpha", guestJoin.Token, nil)
	if status != http.StatusOK || !strings.Contains(string(body), "spotify:track:one") {
		t.Fatalf("search failed: %d %s", status, body)
	}

	// Seed active playback (10s remaining) before guests add tracks
	rt.Spotify.ApplyClusterSnapshot(backend.cluster, nowMs)

	// 5. Add two tracks, reject duplicate
	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/queue", guestJoin.Token, map[string]any{
		"trackUri":   "spotify:track:one",
		"title":      "Alpha",
		"artist":     "Artist A",
		"durationMs": 200000,
	})
	if status != http.StatusCreated {
		t.Fatalf("add track one failed: %d %s", status, body)
	}
	var itemOneResp struct {
		Item core.QueueItem `json:"item"`
	}
	_ = json.Unmarshal(body, &itemOneResp)

	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/queue", guestJoin.Token, map[string]any{
		"trackUri":   "spotify:track:two",
		"title":      "Beta",
		"artist":     "Artist B",
		"durationMs": 210000,
	})
	if status != http.StatusCreated {
		t.Fatalf("add track two failed: %d %s", status, body)
	}
	var itemTwoResp struct {
		Item core.QueueItem `json:"item"`
	}
	_ = json.Unmarshal(body, &itemTwoResp)

	// Duplicate blocked
	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/queue", guestJoin.Token, map[string]any{
		"trackUri":   "spotify:track:one",
		"title":      "Alpha",
		"artist":     "Artist A",
		"durationMs": 200000,
	})
	if status != http.StatusConflict && status != http.StatusBadRequest {
		t.Fatalf("expected duplicate rejection, got %d", status)
	}

	// 6. Reorder optimistic concurrency (stale revision -> 409)
	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/queue/reorder", hostToken, map[string]any{
		"orderedIds":       []string{itemTwoResp.Item.ID, itemOneResp.Item.ID},
		"expectedRevision": 999,
	})
	if status != http.StatusConflict {
		t.Fatalf("expected 409 on stale queue reorder, got %d", status)
	}

	// 7. JIT 1-track dispatch -> itemOne becomes locked
	if _, err := rt.Spotify.MaybeDispatchNext(context.Background(), false, nowMs); err != nil {
		t.Fatalf("RunJITFeeder: %v", err)
	}
	backend.mu.Lock()
	if len(backend.added) != 1 || backend.added[0] != "spotify:track:one" {
		t.Fatalf("expected JIT feeder to dispatch only spotify:track:one, got %v", backend.added)
	}
	backend.mu.Unlock()

	// Verify /api/sync reflects Dealer/cluster state
	status, body = doJSON(t, client, http.MethodGet, baseURL+"/api/sync", guestJoin.Token, nil)
	if status != http.StatusOK || !strings.Contains(string(body), "spotify:track:current") {
		t.Fatalf("sync missing current track: %d %s", status, body)
	}

	// 8. Locked track immutability: 409 for BOTH guest and host, preserved on ClearQueue
	status, _ = doJSON(t, client, http.MethodDelete, baseURL+"/api/queue/"+itemOneResp.Item.ID, guestJoin.Token, nil)
	if status != http.StatusConflict {
		t.Fatalf("expected 409 deleting locked track as guest, got %d", status)
	}
	status, _ = doJSON(t, client, http.MethodDelete, baseURL+"/api/queue/"+itemOneResp.Item.ID, hostToken, nil)
	if status != http.StatusConflict {
		t.Fatalf("expected 409 deleting locked track as host, got %d", status)
	}
	status, _ = doJSON(t, client, http.MethodDelete, baseURL+"/api/queue", hostToken, nil)
	if status != http.StatusOK {
		t.Fatalf("clear queue failed: %d", status)
	}
	q := state.QueuePayload(nil)
	if len(q.Items) != 1 || q.Items[0].ID != itemOneResp.Item.ID || q.Items[0].Status != core.QueueStatusLocked {
		t.Fatalf("expected locked track to survive ClearQueue, got %+v", q.Items)
	}

	// 9. Moderation: mute blocks add, kick closes WS with 4401, ban blocks rejoin, unban restores
	wsCtx, wsCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL+"?token="+guestJoin.Token, nil)
	if err != nil {
		t.Fatalf("guest ws dial: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")

	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/members/"+guestJoin.Member.MemberID, hostToken, map[string]any{
		"action": "mute",
	})
	if status != http.StatusOK {
		t.Fatalf("mute failed: %d", status)
	}
	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/queue", guestJoin.Token, map[string]any{
		"trackUri":   "spotify:track:two",
		"title":      "Beta",
		"artist":     "Artist B",
		"durationMs": 210000,
	})
	if status != http.StatusForbidden {
		t.Fatalf("expected 403 for muted guest adding track, got %d", status)
	}

	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/members/"+guestJoin.Member.MemberID, hostToken, map[string]any{
		"action": "kick",
	})
	if status != http.StatusOK {
		t.Fatalf("kick failed: %d", status)
	}
	var readErr error
	for {
		_, _, readErr = wsConn.Read(wsCtx)
		if readErr != nil {
			break
		}
	}
	if closeStatus := websocket.CloseStatus(readErr); closeStatus != websocket.StatusCode(4401) {
		t.Fatalf("expected WS close code 4401 after kick, got %v (err=%v)", closeStatus, readErr)
	}

	// Guest rejoins after kick, then gets permanently banned
	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/join", "", map[string]string{"displayName": "Guest", "deviceId": "guest-dev"})
	if status != http.StatusOK {
		t.Fatalf("rejoin after kick failed: %d %s", status, body)
	}
	var guestRejoin struct {
		Member core.Member `json:"member"`
	}
	_ = json.Unmarshal(body, &guestRejoin)
	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/members/"+guestRejoin.Member.MemberID, hostToken, map[string]any{
		"action": "ban",
	})
	if status != http.StatusOK {
		t.Fatalf("ban failed: %d", status)
	}
	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/join", "", map[string]string{"displayName": "Guest", "deviceId": "guest-dev"})
	if status != http.StatusForbidden {
		t.Fatalf("expected 403 for banned guest rejoin, got %d", status)
	}
	status, body = doJSON(t, client, http.MethodGet, baseURL+"/api/bans", hostToken, nil)
	if status != http.StatusOK {
		t.Fatalf("list bans failed: %d %s", status, body)
	}
	var bansResp struct {
		Bans []core.BanRecord `json:"bans"`
	}
	_ = json.Unmarshal(body, &bansResp)
	if len(bansResp.Bans) != 1 {
		t.Fatalf("expected 1 ban record, got %d", len(bansResp.Bans))
	}
	status, _ = doJSON(t, client, http.MethodDelete, baseURL+"/api/bans/"+bansResp.Bans[0].BanID, hostToken, nil)
	if status != http.StatusOK {
		t.Fatalf("unban failed: %d", status)
	}
	status, _ = doJSON(t, client, http.MethodPost, baseURL+"/api/join", "", map[string]string{"displayName": "Guest", "deviceId": "guest-dev"})
	if status != http.StatusOK {
		t.Fatalf("expected rejoin after unban, got %d", status)
	}

	// 10. Cross-instance handoff takeover preserves room code & host token
	status, body = doJSON(t, client, http.MethodPost, baseURL+"/api/host/handoff/init", hostToken, nil)
	if status != http.StatusOK {
		t.Fatalf("handoff init failed: %d %s", status, body)
	}
	var initResp struct {
		Token string `json:"handoffToken"`
	}
	_ = json.Unmarshal(body, &initResp)

	req, _ := http.NewRequest(http.MethodGet, baseURL+"/api/host/handoff/export", nil)
	req.Header.Set("X-Handoff-Token", initResp.Token)
	expResp, err := client.Do(req)
	if err != nil || expResp.StatusCode != http.StatusOK {
		t.Fatalf("handoff export failed: err=%v resp=%v", err, expResp)
	}
	defer expResp.Body.Close()
	var bundle core.HandoffBundle
	if err := json.NewDecoder(expResp.Body).Decode(&bundle); err != nil {
		t.Fatalf("decode handoff bundle: %v", err)
	}

	newState := core.RoomStateFromHandoffBundle(bundle, core.Options{RoomName: bundle.RoomName})
	if newState.RoomCode() != "AB12CD" {
		t.Fatalf("expected preserved room code AB12CD, got %s", newState.RoomCode())
	}
	rt2 := app.NewRuntime(app.Options{
		Host:      "127.0.0.1",
		Port:      0,
		BrokerURL: broker.URL,
		NoTunnel:  true,
		Backend:   backend,
	}, newState)
	port2, err := rt2.StartServer()
	if err != nil {
		t.Fatalf("StartServer rt2: %v", err)
	}
	t.Cleanup(rt2.Stop)
	baseURL2 := fmt.Sprintf("http://127.0.0.1:%d", port2)

	// Existing host token still works on new instance
	status, _ = doJSON(t, client, http.MethodGet, baseURL2+"/api/snapshot", hostToken, nil)
	if status != http.StatusOK {
		t.Fatalf("expected preserved host token to work on taken-over runtime, got %d", status)
	}

	// Complete handoff on old instance consumes one-time token
	compBody, _ := json.Marshal(map[string]string{"newTunnelUrl": "https://new-host.trycloudflare.com"})
	compReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/host/handoff/complete", bytes.NewReader(compBody))
	compReq.Header.Set("Content-Type", "application/json")
	compReq.Header.Set("X-Handoff-Token", initResp.Token)
	compResp, err := client.Do(compReq)
	if err != nil || compResp.StatusCode != http.StatusOK {
		t.Fatalf("handoff complete failed: err=%v resp=%v", err, compResp)
	}
	compResp.Body.Close()

	replayReq, _ := http.NewRequest(http.MethodPost, baseURL+"/api/host/handoff/complete", bytes.NewReader(compBody))
	replayReq.Header.Set("Content-Type", "application/json")
	replayReq.Header.Set("X-Handoff-Token", initResp.Token)
	replayResp, err := client.Do(replayReq)
	if err != nil {
		t.Fatalf("handoff replay request failed: %v", err)
	}
	replayResp.Body.Close()
	status = replayResp.StatusCode
	if status != http.StatusUnauthorized && status != http.StatusForbidden {
		t.Fatalf("expected one-time handoff token replay to fail, got %d", status)
	}
}
