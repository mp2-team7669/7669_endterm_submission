#!/bin/sh
# Removes what install.sh added. Your wallet and settings (in ~/.local/share/com.paws.frontend) are kept.
set -e
if [ "$(id -u)" != 0 ]; then exec sudo "$0" "$@"; fi
rm -rf /opt/paws
rm -f /usr/local/bin/paws /usr/share/applications/PAWS.desktop
rm -f /usr/share/icons/hicolor/32x32/apps/paws.png /usr/share/icons/hicolor/128x128/apps/paws.png /usr/share/icons/hicolor/256x256@2/apps/paws.png
echo "PAWS is removed."
