#!/usr/bin/env bash
# Install the rcmd client on Termux.
#
#   pkg install nodejs-lts
#   git clone https://github.com/chern744/rsh ~/rsh
#   bash ~/rsh/install.sh
#
# rcmd is installed as a small wrapper in $PREFIX/bin that runs
# node <clone>/rcmd.mjs, so `git pull` updates the installed command.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${PREFIX:-$HOME/../usr}"
[ -d "$PREFIX" ] || PREFIX="/data/data/com.termux/files/usr"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is required.  Run:  pkg install nodejs-lts" >&2
  exit 1
fi

if ! node -e 'process.exit(typeof WebSocket === "undefined" ? 1 : 0)' 2>/dev/null; then
  echo "your Node is too old (needs the built-in WebSocket, Node 22+)." >&2
  echo "Run:  pkg install nodejs-lts" >&2
  exit 1
fi

mkdir -p "$PREFIX/bin"
chmod +x "$DIR/rcmd.mjs" 2>/dev/null || true

cat > "$PREFIX/bin/rcmd" <<EOF
#!/usr/bin/env bash
exec node "$DIR/rcmd.mjs" "\$@"
EOF
chmod +x "$PREFIX/bin/rcmd"

echo "Installed: $PREFIX/bin/rcmd"
echo "           -> node $DIR/rcmd.mjs"
echo
echo "Because the wrapper points into the clone, 'git pull' updates rcmd."
echo
echo "Next:"
echo "  rcmd --login      # paste the security token from the laptop"
echo "  rcmd              # interactive PowerShell on the laptop"
echo "  rcmd ls           # one-shot command"
