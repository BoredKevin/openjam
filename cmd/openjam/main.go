package main

import (
	"os"
	"runtime"
)

func main() {
	attachConsoleIfNeeded()

	if len(os.Args) > 1 {
		os.Exit(runCLI(os.Args[1:]))
	}

	// Headless Linux servers have no DISPLAY or WAYLAND_DISPLAY: fall back cleanly to CLI.
	if runtime.GOOS == "linux" && os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		os.Exit(runStart(nil))
	}

	// Default GUI launch falls through to the minimal Wails v3 tray-first companion
	// when built with `-tags desktop`. Standard CLI builds run `start` directly.
	os.Exit(runDesktopOrCLI())
}
