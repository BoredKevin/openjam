//go:build !windows

package tunnel

import "os/exec"

func hideSubprocessWindow(_ *exec.Cmd) {}
