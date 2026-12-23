package tunnel

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const cloudflaredReleaseBase = "https://github.com/cloudflare/cloudflared/releases/latest/download/"

// BinaryName returns the OS-specific cloudflared executable name.
func BinaryName() string {
	if runtime.GOOS == "windows" {
		return "cloudflared.exe"
	}
	return "cloudflared"
}

// DownloadURL returns the official GitHub Releases URL for goos/goarch.
func DownloadURL(goos, goarch string) (string, error) {
	switch goos {
	case "windows":
		switch goarch {
		case "amd64":
			return cloudflaredReleaseBase + "cloudflared-windows-amd64.exe", nil
		case "386":
			return cloudflaredReleaseBase + "cloudflared-windows-386.exe", nil
		}
	case "linux":
		switch goarch {
		case "amd64":
			return cloudflaredReleaseBase + "cloudflared-linux-amd64", nil
		case "arm64":
			return cloudflaredReleaseBase + "cloudflared-linux-arm64", nil
		}
	case "darwin":
		switch goarch {
		case "amd64":
			return cloudflaredReleaseBase + "cloudflared-darwin-amd64.tgz", nil
		case "arm64":
			return cloudflaredReleaseBase + "cloudflared-darwin-arm64.tgz", nil
		}
	}
	return "", fmt.Errorf("unsupported platform for cloudflared download: %s/%s", goos, goarch)
}

// EnsureBinary ensures OpenJam's own cloudflared binary exists under configDir/bin,
// downloading it on demand. It intentionally avoids system PATH binaries (e.g. a
// pre-installed Program Files service) so OpenJam always runs an isolated quick tunnel.
func EnsureBinary(ctx context.Context, configDir string, onProgress func(string)) (string, error) {
	name := BinaryName()
	destDir := filepath.Join(configDir, "bin")
	dest := filepath.Join(destDir, name)
	if info, err := os.Stat(dest); err == nil && !info.IsDir() && info.Size() > 0 {
		return dest, nil
	}

	dlURL, err := DownloadURL(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		return "", err
	}
	if onProgress != nil {
		onProgress("Downloading cloudflared...")
	}
	if err := os.MkdirAll(destDir, 0o700); err != nil {
		return "", err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return "", err
	}
	client := &http.Client{Timeout: 2 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("download cloudflared: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download cloudflared: HTTP %d", resp.StatusCode)
	}

	tmp := dest + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return "", err
	}
	_, copyErr := io.Copy(f, resp.Body)
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(tmp)
		return "", copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return "", closeErr
	}
	if err := os.Rename(tmp, dest); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if onProgress != nil {
		onProgress("cloudflared ready")
	}
	return dest, nil
}
