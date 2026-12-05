#!/bin/sh
# Installs PAWS __VERSION__ into /opt/paws, with a menu entry, like any other app.
set -e
cd "$(dirname "$0")"
[ -x paws/bin/paws ] || { echo "PAWS isn't in this folder: unpack the whole download, then run ./install.sh again."; exit 1; }
if [ "$(id -u)" != 0 ]; then exec sudo "$0" "$@"; fi
# What PAWS needs from the system: WebKitGTK 4.1, GTK 3 and tor (its private AI route; libatomic comes with every
# distribution's gcc libraries).
if command -v pacman >/dev/null 2>&1; then pacman -S --needed --noconfirm webkit2gtk-4.1 gtk3 tor
elif command -v dnf >/dev/null 2>&1; then dnf install -y webkit2gtk4.1 gtk3 libatomic tor
elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install libwebkit2gtk-4_1-0 gtk3 libatomic1 tor
else echo "Make sure WebKitGTK 4.1, GTK 3 and tor are installed (your package manager calls them webkit2gtk-4.1 / gtk3 / tor)."
fi
rm -rf /opt/paws
mkdir -p /opt
cp -a paws /opt/paws
ln -sf /opt/paws/bin/paws /usr/local/bin/paws
for size in 32x32 128x128 256x256@2; do
  if [ -f "paws/share/icons/hicolor/$size/apps/paws.png" ]; then
    mkdir -p "/usr/share/icons/hicolor/$size/apps"
    cp "paws/share/icons/hicolor/$size/apps/paws.png" "/usr/share/icons/hicolor/$size/apps/paws.png"
  fi
done
sed 's#^Exec=.*#Exec=/opt/paws/bin/paws#' paws/share/applications/PAWS.desktop > /usr/share/applications/PAWS.desktop
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q /usr/share/icons/hicolor || true
echo "PAWS is installed. Open it from your applications menu (search for PAWS), or run: paws"
