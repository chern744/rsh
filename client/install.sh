#!/usr/bin/env bash
# Install the rsh client on Termux.
#
#   pkg install nodejs-lts git
#   git clone https://github.com/chern744/rsh ~/rsh
#   bash ~/rsh/install.sh
#
# rsh is installed as a small wrapper in $PREFIX/bin that runs
# node <clone>/client/rsh.mjs, so `git pull` updates the installed command.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
# full repo: prefer client/rsh.mjs under the clone root; old client-only
# layout: rsh.mjs sits next to install.sh
if [ -f "$DIR/client/rsh.mjs" ]; then DIR="$DIR/client"; fi
[ -f "$DIR/rsh.mjs" ] || DIR="$(cd "$DIR/.." && pwd)/client"
[ -f "$DIR/rsh.mjs" ] || { echo "rsh.mjs not found next to this script" >&2; exit 1; }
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
chmod +x "$DIR/rsh.mjs" 2>/dev/null || true
[ -f "$DIR/vt.mjs" ] || { echo "vt.mjs is missing from the clone (git pull?)" >&2; exit 1; }

cat > "$PREFIX/bin/rsh" <<EOF
#!/usr/bin/env bash
exec node "$DIR/rsh.mjs" "\$@"
EOF
chmod +x "$PREFIX/bin/rsh"

echo "Installed: $PREFIX/bin/rsh"
echo "           -> node $DIR/rsh.mjs"
echo
echo "Because the wrapper points into the clone, 'git pull' updates rsh."
echo
echo "Next:"
echo "  rsh --login      # paste the security token from the laptop"
echo "  rsh              # interactive PowerShell on the laptop"
echo "  rsh ls           # one-shot command"
