package tunnel

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	DefaultBrokerURL = "https://jam.bkev.in"
	heartbeatPeriod  = 60 * time.Minute
)

var (
	tryCloudflareRe   = regexp.MustCompile(`https://[a-z0-9-]+\.trycloudflare\.com`)
	brokerRetryDelays = []time.Duration{
		2000 * time.Millisecond,
		2000 * time.Millisecond,
		3000 * time.Millisecond,
		3000 * time.Millisecond,
		4000 * time.Millisecond,
		4000 * time.Millisecond,
		5000 * time.Millisecond,
		5000 * time.Millisecond,
	}
)

// Registration holds the active broker room code and revoke credentials.
type Registration struct {
	TunnelURL    string
	Code         string
	RevokeToken  string
	ExpiresInSec int
}

// Manager owns the cloudflared subprocess, optional pre-warming, and broker lifecycle.
type Manager struct {
	port       int
	brokerURL  string
	configDir  string
	httpClient *http.Client
	logger     *slog.Logger

	mu            sync.Mutex
	cmd           *exec.Cmd
	prewarmedURL  string
	prewarmErr    error
	prewarmDone   chan struct{}
	reg           *Registration
	cancelHeart   context.CancelFunc
}

func NewManager(port int, brokerURL, configDir string, logger *slog.Logger) *Manager {
	if brokerURL == "" {
		brokerURL = DefaultBrokerURL
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		port:       port,
		brokerURL:  strings.TrimRight(brokerURL, "/"),
		configDir:  configDir,
		httpClient: &http.Client{Timeout: 10 * time.Second},
		logger:     logger,
	}
}

// Prewarm starts cloudflared in the background so DNS propagation overlaps with setup.
func (m *Manager) Prewarm(ctx context.Context) {
	m.mu.Lock()
	if m.prewarmDone != nil || m.cmd != nil {
		m.mu.Unlock()
		return
	}
	done := make(chan struct{})
	m.prewarmDone = done
	m.mu.Unlock()

	go func() {
		defer close(done)
		url, err := m.spawnTunnel(ctx, 30*time.Second)
		m.mu.Lock()
		m.prewarmedURL = url
		m.prewarmErr = err
		m.mu.Unlock()
		if err != nil {
			m.logger.Warn("tunnel prewarm failed", "err", err)
		} else {
			m.logger.Info("tunnel prewarmed", "url", url)
		}
	}()
}

// Start waits for a pre-warmed tunnel (or spawns one) and registers with the broker.
func (m *Manager) Start(ctx context.Context) (Registration, error) {
	tunnelURL, err := m.acquireTunnelURL(ctx)
	if err != nil {
		return Registration{}, err
	}
	reg, err := m.registerWithBroker(ctx, tunnelURL)
	if err != nil {
		_ = m.Stop(false)
		return Registration{}, err
	}
	m.setRegistration(reg)
	return reg, nil
}

// StartTakeover spawns (or reuses) a tunnel and atomically transfers code to this host.
func (m *Manager) StartTakeover(ctx context.Context, code, oldRevokeToken string) (Registration, error) {
	tunnelURL, err := m.acquireTunnelURL(ctx)
	if err != nil {
		return Registration{}, err
	}
	reg, err := m.transferWithBroker(ctx, code, oldRevokeToken, tunnelURL)
	if err != nil {
		_ = m.Stop(false)
		return Registration{}, err
	}
	m.setRegistration(reg)
	return reg, nil
}

func (m *Manager) acquireTunnelURL(ctx context.Context) (string, error) {
	m.mu.Lock()
	done := m.prewarmDone
	url := m.prewarmedURL
	err := m.prewarmErr
	m.mu.Unlock()

	if done != nil {
		select {
		case <-done:
			m.mu.Lock()
			url, err = m.prewarmedURL, m.prewarmErr
			m.mu.Unlock()
			if err == nil && url != "" {
				return url, nil
			}
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
	return m.spawnTunnel(ctx, 30*time.Second)
}

func (m *Manager) spawnTunnel(ctx context.Context, timeout time.Duration) (string, error) {
	binPath, err := EnsureBinary(ctx, m.configDir, func(msg string) {
		m.logger.Info(msg)
	})
	if err != nil {
		return "", err
	}

	localURL := fmt.Sprintf("http://127.0.0.1:%d", m.port)
	cmd := exec.Command(binPath, "tunnel", "--no-autoupdate", "--url", localURL)
	cmd.Env = m.isolatedEnv()
	hideSubprocessWindow(cmd)
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return "", err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("start cloudflared: %w", err)
	}

	m.mu.Lock()
	m.cmd = cmd
	m.mu.Unlock()

	urlCh := make(chan string, 1)
	connCh := make(chan struct{}, 1)
	scan := func(r io.Reader) {
		sc := bufio.NewScanner(r)
		for sc.Scan() {
			line := sc.Text()
			if match := tryCloudflareRe.FindString(line); match != "" {
				select {
				case urlCh <- match:
				default:
				}
			}
			if strings.Contains(line, "Registered tunnel connection") {
				select {
				case connCh <- struct{}{}:
				default:
				}
			}
		}
	}
	go scan(stderr)
	go scan(stdout)

	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var tunnelURL string
	select {
	case tunnelURL = <-urlCh:
	case <-waitCtx.Done():
		_ = m.Stop(false)
		return "", fmt.Errorf("timed out waiting for cloudflared tunnel URL")
	}

	// Allow Cloudflare edge route propagation settle.
	select {
	case <-connCh:
		time.Sleep(2 * time.Second)
	case <-time.After(6 * time.Second):
	case <-ctx.Done():
		return "", ctx.Err()
	}
	return tunnelURL, nil
}

func (m *Manager) setRegistration(reg Registration) {
	ctx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	m.reg = &reg
	m.cancelHeart = cancel
	m.mu.Unlock()

	go func() {
		ticker := time.NewTicker(heartbeatPeriod)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.brokerURL+"/api/heartbeat/"+reg.Code, nil)
				if err != nil {
					continue
				}
				req.Header.Set("Authorization", "Bearer "+reg.RevokeToken)
				if resp, err := m.httpClient.Do(req); err == nil {
					_ = resp.Body.Close()
				}
			}
		}
	}()
}

func (m *Manager) registerWithBroker(ctx context.Context, tunnelURL string) (Registration, error) {
	body, _ := json.Marshal(map[string]string{"tunnelUrl": tunnelURL})
	return m.postBrokerWithRetry(ctx, m.brokerURL+"/api/register", "", body, "")
}

func (m *Manager) transferWithBroker(ctx context.Context, code, oldToken, tunnelURL string) (Registration, error) {
	body, _ := json.Marshal(map[string]string{"tunnelUrl": tunnelURL})
	return m.postBrokerWithRetry(ctx, m.brokerURL+"/api/transfer/"+code, oldToken, body, code)
}

func (m *Manager) postBrokerWithRetry(ctx context.Context, endpoint, bearer string, body []byte, fallbackCode string) (Registration, error) {
	maxAttempts := len(brokerRetryDelays) + 1
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return Registration{}, err
		}
		req.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		resp, err := m.httpClient.Do(req)
		if err != nil {
			lastErr = err
		} else {
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode < 400 {
				var payload struct {
					Code         string `json:"code"`
					RevokeToken  string `json:"revokeToken"`
					ExpiresInSec int    `json:"expiresInSec"`
				}
				if err := json.Unmarshal(raw, &payload); err != nil {
					return Registration{}, err
				}
				code := payload.Code
				if code == "" {
					code = fallbackCode
				}
				var reqBody struct {
					TunnelURL string `json:"tunnelUrl"`
				}
				_ = json.Unmarshal(body, &reqBody)
				return Registration{
					TunnelURL:    reqBody.TunnelURL,
					Code:         code,
					RevokeToken:  payload.RevokeToken,
					ExpiresInSec: payload.ExpiresInSec,
				}, nil
			}
			lastErr = fmt.Errorf("broker HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
			if !isRetryableStatus(resp.StatusCode, string(raw)) {
				return Registration{}, lastErr
			}
		}
		if attempt < len(brokerRetryDelays) {
			select {
			case <-time.After(brokerRetryDelays[attempt]):
			case <-ctx.Done():
				return Registration{}, ctx.Err()
			}
		}
	}
	if lastErr == nil {
		lastErr = errors.New("broker request failed")
	}
	return Registration{}, lastErr
}

func isRetryableStatus(code int, body string) bool {
	if code == 502 || code == 503 || code == 504 {
		return true
	}
	return code == 422 && strings.Contains(strings.ToLower(body), "health check")
}

// Stop terminates cloudflared and optionally revokes the room code on the broker.
func (m *Manager) Stop(revoke bool) error {
	m.mu.Lock()
	cancelHeart := m.cancelHeart
	m.cancelHeart = nil
	reg := m.reg
	m.reg = nil
	cmd := m.cmd
	m.cmd = nil
	m.mu.Unlock()

	if cancelHeart != nil {
		cancelHeart()
	}
	if revoke && reg != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		req, err := http.NewRequestWithContext(ctx, http.MethodDelete, m.brokerURL+"/api/register/"+reg.Code, nil)
		if err == nil {
			req.Header.Set("Authorization", "Bearer "+reg.RevokeToken)
			if resp, err := m.httpClient.Do(req); err == nil {
				_ = resp.Body.Close()
			}
		}
		cancel()
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}
	return nil
}

// isolatedEnv returns an environment for cloudflared whose HOME/USERPROFILE points
// inside configDir/cfhome so an existing ~/.cloudflared/config.yml or cert.pem is ignored.
func (m *Manager) isolatedEnv() []string {
	cfHome := filepath.Join(m.configDir, "cfhome")
	_ = os.MkdirAll(cfHome, 0o700)
	base := os.Environ()
	out := make([]string, 0, len(base)+4)
	for _, kv := range base {
		upper := strings.ToUpper(kv)
		if strings.HasPrefix(upper, "HOME=") ||
			strings.HasPrefix(upper, "USERPROFILE=") ||
			strings.HasPrefix(upper, "TUNNEL_ORIGIN_CERT=") ||
			strings.HasPrefix(upper, "NO_AUTOUPDATE=") {
			continue
		}
		out = append(out, kv)
	}
	out = append(out,
		"HOME="+cfHome,
		"USERPROFILE="+cfHome,
		"TUNNEL_ORIGIN_CERT=",
		"NO_AUTOUPDATE=true",
	)
	return out
}
