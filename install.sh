#!/usr/bin/env bash
# Top-level shortcut: install the Termux client from a full clone of this repo.
#   git clone https://github.com/chern744/rsh ~/rsh
#   bash ~/rsh/install.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
exec bash "$DIR/client/install.sh"