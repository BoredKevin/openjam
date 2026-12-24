package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/BoredKevin/openjam/internal/core"
	"github.com/BoredKevin/openjam/internal/lyrics"
	"github.com/BoredKevin/openjam/internal/spotify"
	"github.com/coder/websocket"
)

// Server exposes OpenJam's HTTP, WebSocket, and SSE API.
type Server struct {
	state             *core.RoomState
	spotify           *spotify.Service
	lyrics            *lyrics.Service
	hub               *Hub
	onHandoffComplete func(newTunnelURL string)
	mux               *http.ServeMux
}

// Config configures a Server instance.
type Config struct {
	State             *core.RoomState
	Spotify           *spotify.Service
	Lyrics            *lyrics.Service
	OnHandoffComplete func(newTunnelURL string)
}

func New(cfg Config) *Server {
	s := &Server{
		state:             cfg.State,
		spotify:           cfg.Spotify,
		lyrics:            cfg.Lyrics,
		hub:               NewHub(),
		onHandoffComplete: cfg.OnHandoffComplete,
		mux:               http.NewServeMux(),
	}
	s.registerRoutes()
	return s
}

func (s *Server) Hub() *Hub { return s.hub }

// SetSpotify attaches a Spotify service after server creation (used when
// Spotify callbacks need to broadcast on s.Hub()).
func (s *Server) SetSpotify(svc *spotify.Service) { s.spotify = svc }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Handoff-Token")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/snapshot", s.handleSnapshot)
	s.mux.HandleFunc("GET /api/sync", s.handleSync)
	s.mux.HandleFunc("GET /api/lyrics", s.handleLyrics)
	s.mux.HandleFunc("GET /api/ws", s.handleWS)
	s.mux.HandleFunc("GET /api/events", s.handleSSE)

	s.mux.HandleFunc("POST /api/join", s.handleJoin)
	s.mux.HandleFunc("POST /api/host/verify", s.handleHostVerify)
	s.mux.HandleFunc("POST /api/host/transfer", s.handleHostTransfer)
	s.mux.HandleFunc("POST /api/host/handoff/init", s.handleHandoffInit)
	s.mux.HandleFunc("GET /api/host/handoff/export", s.handleHandoffExport)
	s.mux.HandleFunc("POST /api/host/handoff/complete", s.handleHandoffComplete)

	s.mux.HandleFunc("GET /api/search", s.handleSearch)
	s.mux.HandleFunc("GET /api/queue", s.handleGetQueue)
	s.mux.HandleFunc("POST /api/queue", s.handleAddQueue)
	s.mux.HandleFunc("PATCH /api/queue/reorder", s.handleReorderQueue)
	s.mux.HandleFunc("POST /api/queue/reorder", s.handleReorderQueue)
	s.mux.HandleFunc("PATCH /api/queue/{id}", s.handleUpdateQueueItem)
	s.mux.HandleFunc("POST /api/queue/{id}/approve", s.handleApproveQueueItem)
	s.mux.HandleFunc("DELETE /api/queue/{id}", s.handleDeleteQueueItem)
	s.mux.HandleFunc("DELETE /api/queue", s.handleClearQueue)

	s.mux.HandleFunc("POST /api/playback/vote-skip", s.handleVoteSkip)
	s.mux.HandleFunc("POST /api/playback/action", s.handlePlaybackAction)
	s.mux.HandleFunc("POST /api/playback/{action}", s.handlePlaybackAction)
	s.mux.HandleFunc("GET /api/devices", s.handleGetDevices)
	s.mux.HandleFunc("POST /api/devices/select", s.handleSelectDevice)
	s.mux.HandleFunc("POST /api/devices/{id}", s.handleSelectDevice)

	s.mux.HandleFunc("PATCH /api/permissions", s.handlePatchPermissions)
	s.mux.HandleFunc("POST /api/members/{id}/{action}", s.handleManageMember)
	s.mux.HandleFunc("POST /api/members/{id}", s.handleManageMember)
	s.mux.HandleFunc("GET /api/bans", s.handleListBans)
	s.mux.HandleFunc("DELETE /api/bans/{id}", s.handleDeleteBan)
}

func (s *Server) writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) writeError(w http.ResponseWriter, status int, msg string) {
	s.writeJSON(w, status, map[string]string{"detail": msg, "error": msg})
}

func (s *Server) authMember(r *http.Request) (core.Member, bool) {
	token := ""
	if auth := r.Header.Get("Authorization"); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		token = strings.TrimSpace(auth[7:])
	}
	if token == "" {
		token = strings.TrimSpace(r.URL.Query().Get("token"))
	}
	if token == "" {
		return core.Member{}, false
	}
	return s.state.VerifyToken(token)
}

func (s *Server) requireAuth(w http.ResponseWriter, r *http.Request) (core.Member, bool) {
	m, ok := s.authMember(r)
	if !ok {
		s.writeError(w, http.StatusUnauthorized, "Invalid or expired session token")
		return core.Member{}, false
	}
	return m, true
}

func (s *Server) enforce(w http.ResponseWriter, actor core.Member, action core.Action, opts core.AuthzOptions) bool {
	dec := s.state.Authorize(actor, action, opts)
	if !dec.Allowed {
		s.writeError(w, dec.StatusCode, dec.Reason)
		return false
	}
	return true
}

func clientIP(r *http.Request) string {
	if ip := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); ip != "" {
		return ip
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		first, _, _ := strings.Cut(xff, ",")
		if ip := strings.TrimSpace(first); ip != "" {
			return ip
		}
	}
	host, _, _ := strings.Cut(r.RemoteAddr, ":")
	return host
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	s.writeJSON(w, http.StatusOK, map[string]string{"app": "openjam", "status": "ok"})
}

func (s *Server) handleSnapshot(w http.ResponseWriter, r *http.Request) {
	m, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	s.writeJSON(w, http.StatusOK, s.state.Snapshot(&m))
}

func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAuth(w, r); !ok {
		return
	}
	nowMs := time.Now().UnixMilli()
	s.writeJSON(w, http.StatusOK, map[string]any{
		"serverTimeMs": nowMs,
		"nowPlaying":   s.state.NowPlayingAt(nowMs),
	})
}

func (s *Server) handleLyrics(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAuth(w, r); !ok {
		return
	}
	s.writeJSON(w, http.StatusOK, s.state.Lyrics())
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	m, ok := s.authMember(r)
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	if !ok {
		_ = conn.Close(websocket.StatusCode(4401), "Invalid or expired token")
		return
	}

	c := s.hub.addWS(conn, m.MemberID)
	defer func() {
		s.hub.removeWS(c)
		_ = conn.Close(websocket.StatusNormalClosure, "")
		if !s.hub.ActiveMemberIDs()[m.MemberID] {
			if s.state.MarkMemberDisconnected(m.MemberID, float64(time.Now().UnixNano())/1e9) {
				s.hub.Broadcast("members_updated", s.state.Snapshot(nil).Members)
			}
		}
	}()

	if s.state.MarkMemberConnected(m.MemberID, float64(time.Now().UnixNano())/1e9) {
		s.hub.Broadcast("members_updated", s.state.Snapshot(nil).Members)
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go s.hub.runWSWriter(ctx, c)

	wsInit, _ := encodeEvent("snapshot", s.state.Snapshot(&m))
	select {
	case c.send <- wsInit:
	default:
	}

	for {
		if _, _, err := conn.Read(ctx); err != nil {
			return
		}
	}
}

func (s *Server) handleSSE(w http.ResponseWriter, r *http.Request) {
	m, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		s.writeError(w, http.StatusInternalServerError, "Streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	c := s.hub.addSSE(m.MemberID)
	defer s.hub.removeSSE(c)

	_, initFrame := encodeEvent("snapshot", s.state.Snapshot(&m))
	_, _ = fmt.Fprint(w, initFrame)
	flusher.Flush()

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case frame, open := <-c.send:
			if !open {
				return
			}
			_, _ = fmt.Fprint(w, frame)
			flusher.Flush()
		case <-ticker.C:
			_, _ = fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func (s *Server) handleJoin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		DisplayName string `json:"displayName"`
		DeviceID    string `json:"deviceId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	ip := clientIP(r)
	if ban, banned := s.state.FindActiveBan(body.DeviceID, ip); banned {
		s.writeJSON(w, http.StatusForbidden, map[string]any{
			"detail": "You are banned from this room",
			"reason": ban.Reason,
		})
		return
	}
	member, token := s.state.JoinGuest(body.DisplayName, body.DeviceID, ip)
	s.hub.Broadcast("members_updated", s.state.Snapshot(nil).Members)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"memberId":    member.MemberID,
		"role":        member.Role,
		"avatarColor": member.AvatarColor,
		"token":       token,
		"member":      member,
		"snapshot":    s.state.Snapshot(&member),
	})
}

func (s *Server) handleHostVerify(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r)
	if rem := s.state.CheckPinLockout(ip); rem > 0 {
		s.writeError(w, http.StatusTooManyRequests, fmt.Sprintf("Too many attempts. Try again in %ds", rem))
		return
	}
	var body struct {
		Pin      string `json:"pin"`
		MemberID string `json:"memberId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	memberID := body.MemberID
	if memberID == "" {
		if existing, ok := s.authMember(r); ok {
			memberID = existing.MemberID
		}
	}
	member, token, ok := s.state.VerifyHostPin(body.Pin, memberID)
	if !ok {
		rem := s.state.RecordPinFailure(ip)
		if rem > 0 {
			s.writeError(w, http.StatusTooManyRequests, fmt.Sprintf("Too many attempts. Locked for %ds", rem))
			return
		}
		s.writeError(w, http.StatusUnauthorized, "Invalid host PIN")
		return
	}
	s.state.ClearPinFailures(ip)
	s.hub.Broadcast("members_updated", s.state.Snapshot(nil).Members)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"memberId":    member.MemberID,
		"role":        member.Role,
		"avatarColor": member.AvatarColor,
		"token":       token,
		"member":      member,
		"snapshot":    s.state.Snapshot(&member),
	})
}

func (s *Server) handleHostTransfer(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var body struct {
		TargetMemberID string `json:"targetMemberId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	var targetPtr *core.Member
	if target, exists := s.state.GetMember(body.TargetMemberID); exists {
		targetPtr = &target
	}
	if !s.enforce(w, actor, core.ActionHostTransfer, core.AuthzOptions{TargetMember: targetPtr}) {
		return
	}
	prevHost, newHost, ok := s.state.TransferHost(actor.MemberID, body.TargetMemberID)
	if !ok {
		s.writeError(w, http.StatusBadRequest, "Host transfer failed")
		return
	}
	payload := map[string]any{
		"newHostId":        newHost.MemberID,
		"newHostName":      newHost.DisplayName,
		"previousHostId":   prevHost.MemberID,
		"previousHostRole": prevHost.Role,
	}
	s.hub.Broadcast("host_transferred", payload)
	s.hub.Broadcast("members_updated", s.state.Snapshot(nil).Members)
	s.writeJSON(w, http.StatusOK, payload)
}

func (s *Server) handleHandoffInit(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionHostHandoff, core.AuthzOptions{}) {
		return
	}
	sess := s.state.InitHandoff(actor.MemberID, core.DefaultHandoffTTLSec)
	code := s.state.RoomCode()
	cmd := fmt.Sprintf("openjam takeover --code %s --handoff %s", code, sess.Token)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"handoffToken": sess.Token,
		"expiresAt":    sess.ExpiresAt,
		"roomCode":     nullIfEmpty(code),
		"cliCommand":   cmd,
	})
}

func (s *Server) handleHandoffExport(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimSpace(r.Header.Get("X-Handoff-Token"))
	bundle, ok := s.state.ExportHandoffBundle(token)
	if !ok {
		s.writeError(w, http.StatusForbidden, "Invalid or expired handoff token")
		return
	}
	s.writeJSON(w, http.StatusOK, bundle)
}

func (s *Server) handleHandoffComplete(w http.ResponseWriter, r *http.Request) {
	token := strings.TrimSpace(r.Header.Get("X-Handoff-Token"))
	if !s.state.CompleteHandoff(token) {
		s.writeError(w, http.StatusForbidden, "Invalid or expired handoff token")
		return
	}
	var body struct {
		NewTunnelURL string `json:"newTunnelUrl"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	s.hub.Broadcast("host_migrated", map[string]any{
		"tunnelUrl": body.NewTunnelURL,
		"roomCode":  nullIfEmpty(s.state.RoomCode()),
	})
	if s.onHandoffComplete != nil {
		go s.onHandoffComplete(body.NewTunnelURL)
	}
	s.writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAuth(w, r); !ok {
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		s.writeJSON(w, http.StatusOK, map[string]any{"tracks": []any{}})
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if s.spotify == nil {
		s.writeJSON(w, http.StatusOK, map[string]any{"tracks": []any{}})
		return
	}
	tracks, err := s.spotify.Search(r.Context(), q, limit)
	if err != nil {
		s.writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"tracks": tracks})
}

func (s *Server) handleGetQueue(w http.ResponseWriter, r *http.Request) {
	m, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	s.writeJSON(w, http.StatusOK, s.state.QueuePayload(&m))
}

func (s *Server) handleAddQueue(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var body struct {
		TrackURI    string `json:"trackUri"`
		Title       string `json:"title"`
		Artist      string `json:"artist"`
		AlbumArtURL string `json:"albumArtUrl"`
		DurationMs  int    `json:"durationMs"`
		IsExplicit  bool   `json:"isExplicit"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.TrackURI == "" {
		s.writeError(w, http.StatusBadRequest, "trackUri is required")
		return
	}
	if !s.enforce(w, actor, core.ActionQueueCreate, core.AuthzOptions{
		TrackURI:   body.TrackURI,
		IsExplicit: body.IsExplicit,
	}) {
		return
	}
	status := core.QueueStatusQueued
	if s.state.Permissions().RequireApproval && actor.Role == core.RoleGuest {
		status = core.QueueStatusPending
	}
	item := s.state.AddToQueue(core.QueueItem{
		TrackURI:    body.TrackURI,
		Title:       body.Title,
		Artist:      body.Artist,
		AlbumArtURL: body.AlbumArtURL,
		DurationMs:  body.DurationMs,
		IsExplicit:  body.IsExplicit,
		AddedBy:     actor.MemberID,
		Status:      status,
		Source:      core.QueueSourceOpenJam,
	})
	if s.spotify != nil && status == core.QueueStatusQueued {
		go func() { _, _ = s.spotify.MaybeDispatchNext(context.Background(), false, time.Now().UnixMilli()) }()
	}
	qp := s.state.QueuePayload(nil)
	s.hub.Broadcast("queue_updated", qp)
	s.writeJSON(w, http.StatusCreated, map[string]any{"item": item, "queue": qp})
}

func (s *Server) handleReorderQueue(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionQueueReorder, core.AuthzOptions{}) {
		return
	}
	var body struct {
		OrderedIDs       []string `json:"orderedIds"`
		ExpectedRevision *int     `json:"expectedRevision"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	_, okReorder, conflict := s.state.ReorderQueue(body.OrderedIDs, body.ExpectedRevision, actor.MemberID)
	if conflict {
		s.writeError(w, http.StatusConflict, "Queue revision mismatch; please refresh")
		return
	}
	if !okReorder {
		s.writeError(w, http.StatusBadRequest, "Reorder failed")
		return
	}
	qp := s.state.QueuePayload(nil)
	s.hub.Broadcast("queue_updated", qp)
	s.writeJSON(w, http.StatusOK, map[string]any{"queue": qp})
}

func (s *Server) handleUpdateQueueItem(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	item, exists := s.state.GetQueueItem(id)
	if !exists {
		s.writeError(w, http.StatusNotFound, "Queue item not found")
		return
	}
	var body struct {
		Action   string `json:"action"`
		Position *int   `json:"position"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	switch body.Action {
	case "play_next":
		if !s.enforce(w, actor, core.ActionQueuePlayNext, core.AuthzOptions{Item: &item}) {
			return
		}
		s.state.PlayNextQueueItem(id, actor.MemberID)
	case "move":
		if !s.enforce(w, actor, core.ActionQueueMove, core.AuthzOptions{Item: &item}) {
			return
		}
		pos := 0
		if body.Position != nil {
			pos = *body.Position
		}
		s.state.MoveQueueItem(id, pos, actor.MemberID)
	default:
		s.writeError(w, http.StatusBadRequest, "Unsupported queue update action")
		return
	}
	qp := s.state.QueuePayload(nil)
	s.hub.Broadcast("queue_updated", qp)
	s.writeJSON(w, http.StatusOK, map[string]any{"queue": qp})
}

func (s *Server) handleApproveQueueItem(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	item, exists := s.state.GetQueueItem(id)
	if !exists {
		s.writeError(w, http.StatusNotFound, "Queue item not found")
		return
	}
	if !s.enforce(w, actor, core.ActionQueueApprove, core.AuthzOptions{Item: &item}) {
		return
	}
	updated, ok := s.state.ApproveQueueItem(id, actor.MemberID)
	if !ok {
		s.writeError(w, http.StatusConflict, "Track is not pending approval")
		return
	}
	if s.spotify != nil {
		go func() { _, _ = s.spotify.MaybeDispatchNext(context.Background(), false, time.Now().UnixMilli()) }()
	}
	qp := s.state.QueuePayload(nil)
	s.hub.Broadcast("queue_updated", qp)
	s.writeJSON(w, http.StatusOK, map[string]any{"item": updated, "queue": qp})
}

func (s *Server) handleDeleteQueueItem(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	item, exists := s.state.GetQueueItem(id)
	if !exists {
		s.writeError(w, http.StatusNotFound, "Queue item not found")
		return
	}
	if !s.enforce(w, actor, core.ActionQueueDelete, core.AuthzOptions{Item: &item}) {
		return
	}
	if _, removed := s.state.RemoveQueueItem(id); !removed {
		s.writeError(w, http.StatusConflict, "Track is already queued on the speaker and cannot be removed")
		return
	}
	qp := s.state.QueuePayload(nil)
	s.hub.Broadcast("queue_updated", qp)
	s.writeJSON(w, http.StatusOK, map[string]any{"queue": qp})
}

func (s *Server) handleClearQueue(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionQueueClear, core.AuthzOptions{}) {
		return
	}
	includePending := r.URL.Query().Get("includePending") == "true"
	removed := s.state.ClearQueue(includePending)
	qp := s.state.QueuePayload(nil)
	s.hub.Broadcast("queue_updated", qp)
	s.writeJSON(w, http.StatusOK, map[string]any{"removed": removed, "queue": qp})
}

func (s *Server) handleVoteSkip(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionPlaybackVoteSkip, core.AuthzOptions{}) {
		return
	}
	shouldSkip, votes, required := s.state.RegisterSkipVote(actor)
	if shouldSkip && s.spotify != nil {
		_ = s.spotify.PlaybackAction(r.Context(), "next", nil)
	}
	s.hub.Broadcast("now_playing", s.state.NowPlaying())
	s.writeJSON(w, http.StatusOK, map[string]any{
		"skipped":  shouldSkip,
		"votes":    votes,
		"required": required,
	})
}

func (s *Server) handlePlaybackAction(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	var body struct {
		Action        string `json:"action"`
		Value         *int   `json:"value"`
		PositionMs    *int   `json:"positionMs"`
		VolumePercent *int   `json:"volumePercent"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && err != io.EOF {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	action := strings.TrimSpace(r.PathValue("action"))
	if action == "" {
		action = strings.TrimSpace(body.Action)
	}
	if action == "prev" {
		action = "previous"
	}
	val := body.Value
	if val == nil && body.PositionMs != nil {
		val = body.PositionMs
	}
	if val == nil && body.VolumePercent != nil {
		val = body.VolumePercent
	}
	if !s.enforce(w, actor, core.ActionPlaybackControl, core.AuthzOptions{PlaybackAction: action}) {
		return
	}
	if s.spotify != nil {
		if err := s.spotify.PlaybackAction(r.Context(), action, val); err != nil {
			s.writeError(w, http.StatusBadGateway, err.Error())
			return
		}
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"serverTimeMs": time.Now().UnixMilli(),
		"nowPlaying":   s.state.NowPlaying(),
	})
}

func (s *Server) handleGetDevices(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAuth(w, r); !ok {
		return
	}
	devices, activeID, activeName := s.state.Devices()
	s.writeJSON(w, http.StatusOK, map[string]any{
		"devices":          devices,
		"activeDeviceId":   nullIfEmpty(activeID),
		"activeDeviceName": nullIfEmpty(activeName),
	})
}

func (s *Server) handleSelectDevice(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionDeviceSelect, core.AuthzOptions{}) {
		return
	}
	deviceID := strings.TrimSpace(r.PathValue("id"))
	if deviceID == "" {
		var body struct {
			DeviceID string `json:"deviceId"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil && err != io.EOF {
			s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
			return
		}
		deviceID = strings.TrimSpace(body.DeviceID)
	}
	if deviceID == "" {
		s.writeError(w, http.StatusBadRequest, "deviceId is required")
		return
	}
	if s.spotify != nil {
		if err := s.spotify.SelectDevice(r.Context(), deviceID); err != nil {
			s.writeError(w, http.StatusBadGateway, err.Error())
			return
		}
	}
	devs, activeID, activeName := s.state.Devices()
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"activeDeviceId":   nullIfEmpty(activeID),
		"activeDeviceName": nullIfEmpty(activeName),
		"devices":          devs,
	})
}

func (s *Server) handlePatchPermissions(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionPermissionsUpdate, core.AuthzOptions{}) {
		return
	}
	var patch struct {
		AllowGuestQueue      *bool           `json:"allowGuestQueue"`
		RequireApproval      *bool           `json:"requireApproval"`
		AllowGuestSkip       *core.SkipMode  `json:"allowGuestSkip"`
		VoteSkipRatio        *float64        `json:"voteSkipRatio"`
		AllowGuestReorder    *bool           `json:"allowGuestReorder"`
		AllowGuestDeleteOwn  *bool           `json:"allowGuestDeleteOwn"`
		AllowGuestVolume     *bool           `json:"allowGuestVolume"`
		BlockExplicit        *bool           `json:"blockExplicit"`
		AllowDuplicateTracks *bool           `json:"allowDuplicateTracks"`
		MaxQueuedPerGuest    *int            `json:"maxQueuedPerGuest"`
		GlobalLyricsOffsetMs *int            `json:"globalLyricsOffsetMs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	updated := s.state.UpdatePermissions(func(p *core.Permissions) {
		if patch.AllowGuestQueue != nil {
			p.AllowGuestQueue = *patch.AllowGuestQueue
		}
		if patch.RequireApproval != nil {
			p.RequireApproval = *patch.RequireApproval
		}
		if patch.AllowGuestSkip != nil {
			p.AllowGuestSkip = *patch.AllowGuestSkip
		}
		if patch.VoteSkipRatio != nil {
			p.VoteSkipRatio = *patch.VoteSkipRatio
		}
		if patch.AllowGuestReorder != nil {
			p.AllowGuestReorder = *patch.AllowGuestReorder
		}
		if patch.AllowGuestDeleteOwn != nil {
			p.AllowGuestDeleteOwn = *patch.AllowGuestDeleteOwn
		}
		if patch.AllowGuestVolume != nil {
			p.AllowGuestVolume = *patch.AllowGuestVolume
		}
		if patch.BlockExplicit != nil {
			p.BlockExplicit = *patch.BlockExplicit
		}
		if patch.AllowDuplicateTracks != nil {
			p.AllowDuplicateTracks = *patch.AllowDuplicateTracks
		}
		if patch.MaxQueuedPerGuest != nil {
			p.MaxQueuedPerGuest = *patch.MaxQueuedPerGuest
		}
		if patch.GlobalLyricsOffsetMs != nil {
			p.GlobalLyricsOffsetMs = *patch.GlobalLyricsOffsetMs
		}
	})
	s.hub.Broadcast("permissions_updated", updated)
	s.writeJSON(w, http.StatusOK, map[string]any{"permissions": updated})
}

func (s *Server) handleManageMember(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	targetID := r.PathValue("id")
	target, exists := s.state.GetMember(targetID)
	var targetPtr *core.Member
	if exists {
		targetPtr = &target
	}
	var body struct {
		Action string `json:"action"`
		Reason string `json:"reason"`
		BanIP  bool   `json:"banIp"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil && err != io.EOF {
		s.writeError(w, http.StatusBadRequest, "Invalid JSON body")
		return
	}
	action := strings.TrimSpace(r.PathValue("action"))
	if action == "" {
		action = strings.TrimSpace(body.Action)
	}

	switch action {
	case "promote":
		if !s.enforce(w, actor, core.ActionMemberPromote, core.AuthzOptions{TargetMember: targetPtr}) {
			return
		}
		s.state.SetMemberRole(targetID, core.RoleCohost)
	case "demote":
		if !s.enforce(w, actor, core.ActionMemberDemote, core.AuthzOptions{TargetMember: targetPtr}) {
			return
		}
		s.state.SetMemberRole(targetID, core.RoleGuest)
	case "mute":
		if !s.enforce(w, actor, core.ActionMemberMute, core.AuthzOptions{TargetMember: targetPtr}) {
			return
		}
		s.state.SetMemberMuted(targetID, true)
	case "unmute":
		if !s.enforce(w, actor, core.ActionMemberUnmute, core.AuthzOptions{TargetMember: targetPtr}) {
			return
		}
		s.state.SetMemberMuted(targetID, false)
	case "kick":
		if !s.enforce(w, actor, core.ActionMemberKick, core.AuthzOptions{TargetMember: targetPtr}) {
			return
		}
		s.state.KickMember(targetID)
		s.hub.SendToMember(targetID, "member_removed", map[string]any{
			"action":   "kick",
			"reason":   body.Reason,
			"roomName": s.state.RoomName(),
		})
		s.hub.DisconnectMember(targetID, websocket.StatusCode(4401), "Kicked from room")
	case "ban":
		if !s.enforce(w, actor, core.ActionMemberBan, core.AuthzOptions{TargetMember: targetPtr}) {
			return
		}
		s.state.PermabanMember(targetID, actor.MemberID, body.Reason, body.BanIP)
		s.hub.SendToMember(targetID, "member_removed", map[string]any{
			"action":   "ban",
			"reason":   body.Reason,
			"roomName": s.state.RoomName(),
		})
		s.hub.DisconnectMember(targetID, websocket.StatusCode(4401), "Banned from room")
	default:
		s.writeError(w, http.StatusBadRequest, "Unsupported member action")
		return
	}

	members := s.state.Snapshot(nil).Members
	s.hub.Broadcast("members_updated", members)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"members": members,
		"bans":    s.state.BansList(),
	})
}

func (s *Server) handleListBans(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionBansRead, core.AuthzOptions{}) {
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"bans": s.state.BansList()})
}

func (s *Server) handleDeleteBan(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.requireAuth(w, r)
	if !ok {
		return
	}
	if !s.enforce(w, actor, core.ActionMemberUnban, core.AuthzOptions{}) {
		return
	}
	if !s.state.DeleteBan(r.PathValue("id")) {
		s.writeError(w, http.StatusNotFound, "Ban not found")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}
