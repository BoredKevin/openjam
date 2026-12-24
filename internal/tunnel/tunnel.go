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
	// Ensure no stale cloudflared process from an earlier attempt is still running.
	_ = m.Stop(false)

	binPath, err := EnsureBinary(ctx, m.configDir, func(msg string) {
		m.logger.Info(msg)
	})
	if err != nil {
		return "", err
	}

	localURL := fmt.Sprintf("http://127.0.0.1:%d", m.port)
	args := []string{"tunnel"}
	if cfgPath, err := m.quickConfigFile(); err == nil {
		args = append(args, "--config", cfgPath)
	}
	args = append(args, "--no-autoupdate", "--url", localURL)
	cmd := exec.Command(binPath, args...)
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
	exitCh := make(chan error, 1)

	var tailMu sync.Mutex
	var lastLines []string
	recordLine := func(line string) {
		tailMu.Lock()
		lastLines = append(lastLines, line)
		if len(lastLines) > 5 {
			lastLines = lastLines[len(lastLines)-5:]
		}
		tailMu.Unlock()
	}

	scan := func(r io.Reader) {
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 0, 64*1024), 256*1024)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			recordLine(line)
			if strings.Contains(line, "ERR ") || strings.Contains(line, "failed") || strings.Contains(line, "trycloudflare.com") || strings.Contains(line, "Registered tunnel connection") {
				m.logger.Info("[cloudflared] " + line)
			}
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
	var scanWG sync.WaitGroup
	scanWG.Add(2)
	go func() { defer scanWG.Done(); scan(stderr) }()
	go func() { defer scanWG.Done(); scan(stdout) }()
	go func() {
		scanWG.Wait()
		exitCh <- cmd.Wait()
	}()

	waitCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var tunnelURL string
	select {
	case tunnelURL = <-urlCh:
	case exitErr := <-exitCh:
		tailMu.Lock()
		detail := strings.Join(lastLines, " | ")
		tailMu.Unlock()
		if detail != "" {
			return "", fmt.Errorf("cloudflared exited early (%v): %s", exitErr, detail)
		}
		return "", fmt.Errorf("cloudflared exited early: %v", exitErr)
	case <-waitCtx.Done():
		_ = m.Stop(false)
		tailMu.Lock()
		detail := strings.Join(lastLines, " | ")
		tailMu.Unlock()
		if detail != "" {
			return "", fmt.Errorf("timed out waiting for cloudflared tunnel URL (last output: %s)", detail)
		}
		return "", fmt.Errorf("timed out waiting for cloudflared tunnel URL")
	}

	// Wait for cloudflared to establish an edge connection before asking the broker to probe /api/health.
	select {
	case <-connCh:
		m.logger.Info("cloudflared edge connection registered; waiting for DNS propagation...")
		time.Sleep(2 * time.Second)
	case <-time.After(15 * time.Second):
		m.logger.Warn("cloudflared did not report Registered tunnel connection within 15s; proceeding to broker verification")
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
			delay := brokerRetryDelays[attempt]
			m.logger.Info("tunnel still propagating on Cloudflare edge; retrying broker registration",
				"attempt", attempt+1, "maxAttempts", maxAttempts, "retryIn", delay.String(), "lastErr", lastErr)
			select {
			case <-time.After(delay):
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

// quickConfigFile writes a minimal valid YAML file inside configDir so cloudflared
// never reads an existing ~/.cloudflared/config.yml from another installation.
func (m *Manager) quickConfigFile() (string, error) {
	if m.configDir == "" {
		return "", errors.New("no configDir set")
	}
	if err := os.MkdirAll(m.configDir, 0o700); err != nil {
		return "", err
	}
	p := filepath.Join(m.configDir, "cloudflared-quick.yml")
	if err := os.WriteFile(p, []byte("no-autoupdate: true\n"), 0o600); err != nil {
		return "", err
	}
	return p, nil
}
