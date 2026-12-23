package main

// runDesktopOrCLI is overridden by the desktop build tag to launch Wails v3.
func runDesktopOrCLI() int {
	return runStart(nil)
}
