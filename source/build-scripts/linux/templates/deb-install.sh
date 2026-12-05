#!/bin/sh
# Installs PAWS __VERSION__ after checking that this copy is exactly the one that was built (nothing damaged or changed).
cd "$(dirname "$0")" || exit 1
DEB="__DEB__"
EXPECTED="__HASH__"

say() { # $1: error or info, $2: the message: always in the terminal, and in a window when there is a desktop
  printf '%s\n' "$2"
  [ -n "$DISPLAY$WAYLAND_DISPLAY" ] || return 0
  if command -v zenity >/dev/null 2>&1; then zenity "--$1" --title="PAWS" --width=420 --text="$2" 2>/dev/null
  elif command -v kdialog >/dev/null 2>&1; then if [ "$1" = error ]; then kdialog --title PAWS --error "$2"; else kdialog --title PAWS --msgbox "$2"; fi; fi
}

if [ ! -f "$DEB" ]; then
  say error "PAWS isn't in this folder. Unzip the whole download, then open Install PAWS.sh again."
  exit 1
fi
ACTUAL=$(sha256sum "$DEB" 2>/dev/null | cut -d' ' -f1)
if [ "$ACTUAL" != "$EXPECTED" ]; then
  say error "This copy of PAWS is damaged or was changed after it was built, so it won't be installed. Delete it and download PAWS again."
  exit 1
fi
APT=$(command -v apt-get)
if [ -z "$APT" ]; then
  say error "This installer is for Ubuntu, Debian, Linux Mint, Pop!_OS and other Linux systems that use apt."
  exit 1
fi
# Installing needs your password: a window asks for it on a desktop, else the terminal does.
if [ "$(id -u)" = 0 ]; then AS_ROOT=""
elif [ -n "$DISPLAY$WAYLAND_DISPLAY" ] && command -v pkexec >/dev/null 2>&1; then AS_ROOT=pkexec
else AS_ROOT=sudo
fi
if ! $AS_ROOT "$APT" install -y "$(pwd)/$DEB"; then
  say error "Installing PAWS didn't finish. Open a terminal in this folder and run:  sudo apt install ./$DEB"
  exit 1
fi
say info "PAWS is installed. Open it from your applications menu: search for PAWS."
