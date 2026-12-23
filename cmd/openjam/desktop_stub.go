//go:build !windows

package main

// runDesktopOrCLI falls back to CLI start on non-Windows builds.
func runDesktopOrCLI() int {
	return runStart(nil)
}
