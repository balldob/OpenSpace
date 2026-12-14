[ -f ~/.bashrc ] && . ~/.bashrc
# Log in on tty1 -> straight into open space.
if [ -z "$WAYLAND_DISPLAY" ] && [ -z "$DISPLAY" ] && [ "$(tty)" = "/dev/tty1" ]; then
	exec openspace-session
fi
