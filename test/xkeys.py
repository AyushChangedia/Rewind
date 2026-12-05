#!/usr/bin/env python3
"""Press real keys through the X server (XTEST), like a person would.

Used by test/shortcut.js: Chrome handles extension shortcuts in the browser
process, so key events injected into the page (CDP, Playwright) never trigger
them, and activeTab is only granted for a real invocation.

    python3 test/xkeys.py --pointer 600 400 --click alt+t
    python3 test/xkeys.py escape

Needs $DISPLAY (e.g. from xvfb-run) and python-xlib (pip install python-xlib).
"""
import sys
import time

from Xlib import X, XK, display
from Xlib.ext import xtest

ALIASES = {
    'alt': 'Alt_L',
    'ctrl': 'Control_L',
    'shift': 'Shift_L',
    'esc': 'Escape',
    'escape': 'Escape',
    'left': 'Left',
    'right': 'Right',
    'enter': 'Return',
}

d = display.Display()


def keycode(name):
    sym = XK.string_to_keysym(ALIASES.get(name.lower(), name))
    code = d.keysym_to_keycode(sym) if sym else 0
    if not code:
        raise SystemExit(f'xkeys: unknown key {name!r}')
    return code


def press(combo):
    codes = [keycode(k) for k in combo.split('+')]
    for c in codes:
        xtest.fake_input(d, X.KeyPress, c)
        d.sync()
        time.sleep(0.03)
    for c in reversed(codes):
        xtest.fake_input(d, X.KeyRelease, c)
        d.sync()
        time.sleep(0.03)


args = sys.argv[1:]
while args:
    arg = args.pop(0)
    if arg == '--pointer':
        x, y = int(args.pop(0)), int(args.pop(0))
        xtest.fake_input(d, X.MotionNotify, x=x, y=y)
        d.sync()
    elif arg == '--click':
        xtest.fake_input(d, X.ButtonPress, 1)
        d.sync()
        time.sleep(0.03)
        xtest.fake_input(d, X.ButtonRelease, 1)
        d.sync()
    else:
        press(arg)
    time.sleep(0.05)
