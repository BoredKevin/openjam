package server

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type wsClient struct {
	conn     *websocket.Conn
	memberID string
	send     chan []byte
}

type sseClient struct {
	memberID string
	send     chan string
}

// Hub fans out room events to connected WebSocket and SSE clients.
type Hub struct {
	mu         sync.RWMutex
	wsClients  map[*wsClient]struct{}
	sseClients map[*sseClient]struct{}
}

func NewHub() *Hub {
	return &Hub{
		wsClients:  make(map[*wsClient]struct{}),
		sseClients: make(map[*sseClient]struct{}),
	}
}

func (h *Hub) addWS(conn *websocket.Conn, memberID string) *wsClient {
	c := &wsClient{
		conn:     conn,
		memberID: memberID,
		send:     make(chan []byte, 32),
	}
	h.mu.Lock()
	h.wsClients[c] = struct{}{}
	h.mu.Unlock()
	return c
}

func (h *Hub) removeWS(c *wsClient) {
	h.mu.Lock()
	if _, ok := h.wsClients[c]; ok {
		delete(h.wsClients, c)
		close(c.send)
	}
	h.mu.Unlock()
}

func (h *Hub) addSSE(memberID string) *sseClient {
	c := &sseClient{
		memberID: memberID,
		send:     make(chan string, 32),
	}
	h.mu.Lock()
	h.sseClients[c] = struct{}{}
	h.mu.Unlock()
	return c
}

func (h *Hub) removeSSE(c *sseClient) {
	h.mu.Lock()
	if _, ok := h.sseClients[c]; ok {
		delete(h.sseClients, c)
		close(c.send)
	}
	h.mu.Unlock()
}

// ActiveMemberIDs returns member IDs holding at least one live WS or SSE connection.
func (h *Hub) ActiveMemberIDs() map[string]bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make(map[string]bool)
	for c := range h.wsClients {
		if c.memberID != "" {
			out[c.memberID] = true
		}
	}
	for c := range h.sseClients {
		if c.memberID != "" {
			out[c.memberID] = true
		}
	}
	return out
}

// Broadcast sends event and JSON-encoded data to every connected client.
func (h *Hub) Broadcast(event string, data any) {
	wsPayload, ssePayload := encodeEvent(event, data)
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.wsClients {
		select {
		case c.send <- wsPayload:
		default:
		}
	}
	for c := range h.sseClients {
		select {
		case c.send <- ssePayload:
		default:
		}
	}
}

// SendToMember delivers an event only to connections owned by memberID.
func (h *Hub) SendToMember(memberID, event string, data any) {
	wsPayload, ssePayload := encodeEvent(event, data)
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.wsClients {
		if c.memberID == memberID {
			select {
			case c.send <- wsPayload:
			default:
			}
		}
	}
	for c := range h.sseClients {
		if c.memberID == memberID {
			select {
			case c.send <- ssePayload:
			default:
			}
		}
	}
}

// DisconnectMember closes all active WebSocket and SSE streams for memberID with code 4401.
func (h *Hub) DisconnectMember(memberID string, code websocket.StatusCode, reason string) {
	h.mu.Lock()
	var toClose []*websocket.Conn
	for c := range h.wsClients {
		if c.memberID == memberID {
			toClose = append(toClose, c.conn)
			delete(h.wsClients, c)
			close(c.send)
		}
	}
	for c := range h.sseClients {
		if c.memberID == memberID {
			delete(h.sseClients, c)
			close(c.send)
		}
	}
	h.mu.Unlock()

	for _, conn := range toClose {
		go func(c *websocket.Conn) {
			_ = c.Close(code, reason)
		}(conn)
	}
}

func (h *Hub) runWSWriter(ctx context.Context, c *wsClient) {
	for {
		select {
		case <-ctx.Done():
			return
		case msg, ok := <-c.send:
			if !ok {
				return
			}
			wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := c.conn.Write(wctx, websocket.MessageText, msg)
			cancel()
			if err != nil {
				return
			}
		}
	}
}

func encodeEvent(event string, data any) ([]byte, string) {
	body, _ := json.Marshal(data)
	wsFrame, _ := json.Marshal(map[string]any{
		"event": event,
		"data":  json.RawMessage(body),
	})
	sseFrame := fmt.Sprintf("event: %s\ndata: %s\n\n", event, string(body))
	return wsFrame, sseFrame
}
