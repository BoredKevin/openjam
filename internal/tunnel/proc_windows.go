//go:build windows

package tunnel

import (
	"os/exec"
	"syscall"
)

// hideSubprocessWindow prevents Windows from flashing an empty console window
// when spawning cloudflared from a GUI-subsystem binary.
func hideSubprocessWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
