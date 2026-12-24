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
	"net"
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

	PhaseIdle        = "idle"
	PhasePrewarming  = "prewarming"
	PhasePropagating = "propagating"
	PhaseReady       = "ready"
	PhaseRegistering = "registering"
	PhaseConnected   = "connected"
	PhaseError       = "error"
)

var (
	tryCloudflareRe   = regexp.MustCompile(`https://[a-z0-9-]+\.trycloudflare\.com`)
	brokerRetryDelays = []time.Duration{
		2000 * time.Millisecond,
		3000 * time.Millisecond,
		4000 * time.Millisecond,
	}
	propagationTimeout  = 25 * time.Second
	propagationInterval = 1 * time.Second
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
	port        int
	brokerURL   string
	configDir   string
	httpClient  *http.Client
	probeClient *http.Client
	logger      *slog.Logger

	mu           sync.Mutex
	cmd          *exec.Cmd
	prewarmedURL string
	prewarmErr   error
	prewarmDone  chan struct{}
	reg          *Registration
	cancelHeart  context.CancelFunc
	phase        string
	lastErr      string
}

func NewManager(port int, brokerURL, configDir string, logger *slog.Logger) *Manager {
	if brokerURL == "" {
		brokerURL = DefaultBrokerURL
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Manager{
		port:        port,
		brokerURL:   strings.TrimRight(brokerURL, "/"),
		configDir:   configDir,
		httpClient:  &http.Client{Timeout: 10 * time.Second},
		probeClient: newCloudflareDNSClient(4 * time.Second),
		logger:      logger,
		phase:       PhaseIdle,
	}
}

// newCloudflareDNSClient returns an HTTP client whose DNS resolver queries 1.1.1.1:53
// directly, bypassing Windows' negative DNS cache for newly minted trycloudflare.com subdomains.
func newCloudflareDNSClient(timeout time.Duration) *http.Client {
	resolver := &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			d := net.Dialer{Timeout: 3 * time.Second}
			return d.DialContext(ctx, "udp", "1.1.1.1:53")
		},
	}
	dialer := &net.Dialer{
		Timeout:  timeout,
		Resolver: resolver,
	}
	tr := &http.Transport{
		DialContext:         dialer.DialContext,
		TLSHandshakeTimeout: timeout,
		DisableKeepAlives:   true,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
	}
}

func (m *Manager) setPhase(phase, errMsg string) {
	m.mu.Lock()
	m.phase = phase
	m.lastErr = errMsg
	m.mu.Unlock()
}

// Phase returns the current tunnel lifecycle phase and any last error message.
func (m *Manager) Phase() (string, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.phase, m.lastErr
}

// CurrentRegistration returns a copy of the active broker registration, if any.
func (m *Manager) CurrentRegistration() *Registration {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.reg == nil {
		return nil
	}
	cp := *m.reg
	return &cp
}

// Prewarm starts cloudflared and verifies edge DNS propagation in the background
// without touching the Cloudflare Workers broker.
func (m *Manager) Prewarm(ctx context.Context) {
	m.mu.Lock()
	if m.prewarmDone != nil || m.cmd != nil {
		m.mu.Unlock()
		return
	}
	done := make(chan struct{})
	m.prewarmDone = done
	m.phase = PhasePrewarming
	m.lastErr = ""
	m.mu.Unlock()

	go func() {
		defer close(done)
		url, err := m.spawnTunnel(ctx, 30*time.Second)
		if err == nil {
			m.setPhase(PhasePropagating, "")
			if propErr := m.waitForPropagation(ctx, url); propErr != nil {
				m.logger.Warn("tunnel propagation probe timed out; will still allow broker check", "url", url, "err", propErr)
			} else {
				m.logger.Info("tunnel propagated and healthy via 1.1.1.1", "url", url)
			}
		}
		m.mu.Lock()
		m.prewarmedURL = url
		m.prewarmErr = err
		if err != nil {
			m.phase = PhaseError
			m.lastErr = err.Error()
		} else {
			m.phase = PhaseReady
			m.lastErr = ""
		}
		m.mu.Unlock()
		if err != nil {
			m.logger.Warn("tunnel prewarm failed", "err", err)
		} else {
			m.logger.Info("tunnel prewarmed and ready", "url", url)
		}
	}()
}

// Start waits for a pre-warmed (and propagated) tunnel or spawns one, then registers with the broker.
func (m *Manager) Start(ctx context.Context) (Registration, error) {
	tunnelURL, err := m.acquireTunnelURL(ctx)
	if err != nil {
		m.setPhase(PhaseError, err.Error())
		return Registration{}, err
	}
	m.setPhase(PhaseRegistering, "")
	reg, err := m.registerWithBroker(ctx, tunnelURL)
	if err != nil {
		m.setPhase(PhaseError, err.Error())
		_ = m.Stop(false)
		return Registration{}, err
	}
	m.setRegistration(reg)
	m.setPhase(PhaseConnected, "")
	return reg, nil
}

// StartTakeover spawns (or reuses) a tunnel and atomically transfers code to this host.
func (m *Manager) StartTakeover(ctx context.Context, code, oldRevokeToken string) (Registration, error) {
	tunnelURL, err := m.acquireTunnelURL(ctx)
	if err != nil {
		m.setPhase(PhaseError, err.Error())
		return Registration{}, err
	}
	m.setPhase(PhaseRegistering, "")
	reg, err := m.transferWithBroker(ctx, code, oldRevokeToken, tunnelURL)
	if err != nil {
		m.setPhase(PhaseError, err.Error())
		_ = m.Stop(false)
		return Registration{}, err
	}
	m.setRegistration(reg)
	m.setPhase(PhaseConnected, "")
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

	m.setPhase(PhasePrewarming, "")
	url, err = m.spawnTunnel(ctx, 30*time.Second)
	if err != nil {
		return "", err
	}
	m.setPhase(PhasePropagating, "")
	if propErr := m.waitForPropagation(ctx, url); propErr != nil {
		m.logger.Warn("tunnel propagation probe timed out; proceeding to broker check", "url", url, "err", propErr)
	}
	return url, nil
}

// waitForPropagation polls <tunnelURL>/api/health directly via 1.1.1.1 DNS until it receives
// HTTP 200 with {"app":"openjam"}, preventing wasted Cloudflare Workers broker retries.
func (m *Manager) waitForPropagation(ctx context.Context, tunnelURL string) error {
	healthURL := strings.TrimRight(tunnelURL, "/") + "/api/health"
	deadline := time.NewTimer(propagationTimeout)
	defer deadline.Stop()
	ticker := time.NewTicker(propagationInterval)
	defer ticker.Stop()

	var lastErr error
	for {
		if err := m.probeHealthOnce(ctx, healthURL); err == nil {
			return nil
		} else {
			lastErr = err
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			if lastErr != nil {
				return fmt.Errorf("tunnel not reachable after %s: %w", propagationTimeout, lastErr)
			}
			return fmt.Errorf("tunnel not reachable after %s", propagationTimeout)
		case <-ticker.C:
		}
	}
}

func (m *Manager) probeHealthOnce(ctx context.Context, healthURL string) error {
	reqCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, healthURL, nil)
	if err != nil {
		return err
	}
	client := m.probeClient
	if client == nil {
		client = m.httpClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health HTTP %d", resp.StatusCode)
	}
	var payload struct {
		App string `json:"app"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&payload); err != nil {
		return err
	}
	if payload.App != "openjam" {
		return fmt.Errorf("unexpected health payload app=%q", payload.App)
	}
	return nil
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

	// Wait for cloudflared to establish an edge connection before probing /api/health.
	select {
	case <-connCh:
		m.logger.Info("cloudflared edge connection registered; verifying DNS propagation via 1.1.1.1...")
	case <-time.After(15 * time.Second):
		m.logger.Warn("cloudflared did not report Registered tunnel connection within 15s; probing health directly")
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
	m.prewarmedURL = ""
	m.prewarmErr = nil
	m.prewarmDone = nil
	m.phase = PhaseIdle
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
