//go:build windows

package main

import (
	"os"
	"syscall"
)

const attachParentProcess = ^uint32(0)

var (
	kernel32      = syscall.NewLazyDLL("kernel32.dll")
	attachConsole = kernel32.NewProc("AttachConsole")
)

// attachConsoleIfNeeded binds stdout/stderr to the parent terminal when CLI arguments
// are passed to a binary compiled with -H=windowsgui. Double-clicking opens no console.
func attachConsoleIfNeeded() {
	if len(os.Args) <= 1 {
		return
	}
	if r1, _, _ := attachConsole.Call(uintptr(attachParentProcess)); r1 != 0 {
		if f, err := os.OpenFile("CONOUT$", os.O_WRONLY, 0); err == nil {
			os.Stdout = f
			os.Stderr = f
		}
		if f, err := os.OpenFile("CONIN$", os.O_RDONLY, 0); err == nil {
			os.Stdin = f
		}
	}
}
