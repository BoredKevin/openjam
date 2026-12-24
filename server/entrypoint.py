"""PyInstaller entrypoint for standalone OpenJam binaries."""

import sys
from openjam.cli import main

if __name__ == "__main__":
    sys.exit(main())
