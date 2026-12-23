package spotify

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/coder/websocket"
)

const (
	DefaultDealerURL   = "wss://dealer.spotify.com/"
	dealerPingInterval = 30 * time.Second
)

// DealerEvent represents a push message received from Spotify's Dealer WebSocket.
type DealerEvent struct {
	URI          string
	ConnectionID string
	Raw          []byte
}

// DealerLoop maintains a persistent WebSocket to dealer.spotify.com with 30s pings
// and exponential backoff reconnects, invoking onEvent for every cluster push.
func DealerLoop(
	ctx context.Context,
	dealerURL string,
	tokenFn func(context.Context) (string, error),
	onEvent func(DealerEvent),
	logger *slog.Logger,
) {
	if dealerURL == "" {
		dealerURL = DefaultDealerURL
	}
	if logger == nil {
		logger = slog.Default()
	}

	backoff := time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		token, err := tokenFn(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			logger.Warn("dealer token fetch failed", "err", err)
			if !sleepCtx(ctx, backoff) {
				return
			}
			backoff = min(backoff*2, 30*time.Second)
			continue
		}

		err = runDealerSession(ctx, dealerURL, token, onEvent)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			logger.Debug("dealer session ended, reconnecting", "err", err, "backoff", backoff)
		}
		if !sleepCtx(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func runDealerSession(
	ctx context.Context,
	dealerURL string,
	accessToken string,
	onEvent func(DealerEvent),
) error {
	sep := "?"
	if strings.Contains(dealerURL, "?") {
		sep = "&"
	}
	conn, resp, err := websocket.Dial(ctx, dealerURL+sep+"access_token="+accessToken, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return errors.New("dealer dial failed") // avoid leaking access_token in logs
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	pingCtx, cancelPing := context.WithCancel(ctx)
	defer cancelPing()
	go func() {
		ticker := time.NewTicker(dealerPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-pingCtx.Done():
				return
			case <-ticker.C:
				wctx, cancel := context.WithTimeout(pingCtx, 5*time.Second)
				_ = conn.Write(wctx, websocket.MessageText, []byte(`{"type":"ping"}`))
				cancel()
			}
		}
	}()

	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return err
		}
		var env struct {
			URI     string            `json:"uri"`
			Headers map[string]string `json:"headers"`
		}
		if err := json.Unmarshal(data, &env); err != nil {
			continue
		}
		ev := DealerEvent{
			URI: env.URI,
			Raw: data,
		}
		for k, v := range env.Headers {
			if strings.EqualFold(k, "Spotify-Connection-Id") {
				ev.ConnectionID = v
				break
			}
		}
		if ev.ConnectionID != "" || strings.Contains(ev.URI, "connect-state") {
			if onEvent != nil {
				onEvent(ev)
			}
		}
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
