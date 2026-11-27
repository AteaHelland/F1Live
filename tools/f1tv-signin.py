#!/usr/bin/env python3
"""Sign in to F1 TV on this computer and send the token to the dashboard.

Opens Firefox with its own profile on F1's sign-in page. Sign in like you normally would;
the script reads the F1 TV token from that profile's cookies and sends it to the dashboard.
The profile keeps you signed in, so next time F1 often hands out a new token without asking
for the password at all.

Over SSH (no screen): it starts a private virtual screen with Firefox in it, which you see
through the SSH connection. Connect with a port forward, then open the screen:
    ssh -L 5901:localhost:5901 serv@192.168.1.250
    python3 /opt/f1live/tools/f1tv-signin.py
    Mac:  Finder > Go > Connect to Server > vnc://localhost:5901 (password is printed)
    iPad: an SSH app with the same port forward, plus a VNC viewer app on localhost:5901
Everything closes again once the token is sent. Needs once: sudo apt install -y xvfb x11vnc

On a computer with a screen, Firefox just opens there.

Needs Python 3 and Firefox. Settings (environment variables, all optional):
    F1LIVE_URL     dashboard address              (default http://127.0.0.1:3080)
    F1LIVE_SECRET  the dashboard's F1LIVE_SECRET  (default: read from /opt/f1live/login/.env or
                   /opt/f1live/.env, else asked once and saved in ~/.config/f1tv-signin/secret)
"""
import base64
import getpass
import glob
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

DASHBOARD = os.environ.get('F1LIVE_URL', 'http://127.0.0.1:3080').rstrip('/')
LOGIN_URL = 'https://account.formula1.com/#/en/login?redirect=https%3A%2F%2Fwww.formula1.com%2Fen&lead_source=web_f1core&ch=COWB'
CONFIG = os.path.expanduser('~/.config/f1tv-signin')
WAIT_MINUTES = 10
VNC_PORT = int(os.environ.get('F1TV_VNC_PORT', '5901'))
SCREEN = ':98'

FRESH_HOURS = 72  # a just-issued token has ~96 h; anything older may be the one we already have


def profile_dir():
    # Snap Firefox (Ubuntu's default) can't use hidden folders in $HOME, so keep the profile
    # in the snap's own folder when that's the Firefox we have.
    snap = os.path.expanduser('~/snap/firefox/common')
    base = snap if os.path.isdir(snap) else os.path.expanduser('~/.local/share')
    path = os.path.join(base, 'f1tv-signin-profile')
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def read_secret():
    if 'F1LIVE_SECRET' in os.environ:  # set but empty = the dashboard has no secret
        return os.environ['F1LIVE_SECRET'].strip()
    for path in ('/opt/f1live/login/.env', '/opt/f1live/.env', os.path.join(CONFIG, 'secret')):
        try:
            with open(path) as f:
                for line in f:
                    if path.endswith('secret'):
                        return line.strip()
                    if line.startswith('F1LIVE_SECRET='):
                        return line.split('=', 1)[1].strip().strip('"\'')
        except OSError:
            pass
    s = getpass.getpass('Dashboard F1LIVE_SECRET (Enter if none): ').strip()
    os.makedirs(CONFIG, mode=0o700, exist_ok=True)
    fd = os.open(os.path.join(CONFIG, 'secret'), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write(s + '\n')
    return s


def token_from_cookie(value):
    s = value
    for _ in range(3):
        try:
            j = json.loads(s)
            t = (j.get('data') or {}).get('subscriptionToken') or j.get('subscriptionToken')
            return t if isinstance(t, str) else None
        except (ValueError, AttributeError):
            s = urllib.parse.unquote(s)
    return None


def expiry(token):
    try:
        part = token.split('.')[1]
        return json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4))).get('exp')
    except Exception:
        return None


def read_token(profile):
    """The newest valid F1 TV token in the profile's cookies, or None."""
    db = os.path.join(profile, 'cookies.sqlite')
    if not os.path.exists(db):
        return None
    # Firefox keeps the database locked while it runs; read a copy (with its write-ahead log).
    with tempfile.TemporaryDirectory() as tmp:
        for f in glob.glob(db + '*'):
            shutil.copy2(f, tmp)
        try:
            con = sqlite3.connect(os.path.join(tmp, 'cookies.sqlite'))
            rows = con.execute("SELECT value FROM moz_cookies WHERE name = 'login-session' AND host LIKE '%formula1.com'").fetchall()
            con.close()
        except sqlite3.Error:
            return None
    best = None
    for (value,) in rows:
        t = token_from_cookie(value)
        exp = expiry(t) if t else None
        if exp and exp > time.time() and (best is None or exp > expiry(best)):
            best = t
    return best


def send(token, secret):
    req = urllib.request.Request(
        DASHBOARD + '/api/token', method='POST',
        data=json.dumps({'token': token, 'source': 'auto'}).encode(),
        headers={'Content-Type': 'application/json', **({'X-F1Live-Secret': secret} if secret else {})})
    try:
        with urllib.request.urlopen(req, timeout=15):
            return
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors='replace')[:200]
        raise SystemExit(f'The dashboard refused the token ({e.code}): {body}'
                         + ('\nWrong secret? Delete ~/.config/f1tv-signin/secret and run again.' if e.code == 401 else ''))
    except urllib.error.URLError as e:
        raise SystemExit(f"Couldn't reach the dashboard at {DASHBOARD}: {e.reason}")


def start_private_screen():
    """Xvfb + x11vnc on localhost only, for use over an SSH port forward. Returns the processes."""
    missing = [p for p in ('Xvfb', 'x11vnc') if not shutil.which(p)]
    if missing:
        raise SystemExit(f"No screen here (SSH), and {' and '.join(missing)} isn't installed.\n"
                         'Install once with:  sudo apt install -y xvfb x11vnc')
    n = SCREEN.lstrip(':')
    if os.path.exists(f'/tmp/.X{n}-lock'):
        raise SystemExit(f'Screen {SCREEN} is already in use (is another sign-in running?). '
                         f'If not: rm /tmp/.X{n}-lock and try again.')
    procs = [subprocess.Popen(['Xvfb', SCREEN, '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)]
    time.sleep(1)
    password = base64.urlsafe_b64encode(os.urandom(6)).decode()[:8]
    passfile = os.path.join(tempfile.mkdtemp(prefix='f1tv-'), 'vncpass')
    subprocess.run(['x11vnc', '-storepasswd', password, passfile], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    procs.append(subprocess.Popen(
        ['x11vnc', '-display', SCREEN, '-localhost', '-rfbport', str(VNC_PORT), '-rfbauth', passfile,
         '-forever', '-shared', '-quiet'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
    time.sleep(1.5)
    os.remove(passfile)
    for p in procs:
        if p.poll() is not None:
            stop(procs)
            raise SystemExit('The private screen did not start (Xvfb or x11vnc exited).')
    os.environ['DISPLAY'] = SCREEN
    print(f"""
Private screen ready. If you didn't connect with  ssh -L {VNC_PORT}:localhost:{VNC_PORT} ...
reconnect that way, then open the screen:
  Mac:  Finder > Go > Connect to Server >  vnc://localhost:{VNC_PORT}
  iPad: a VNC viewer app (e.g. RealVNC Viewer) on localhost:{VNC_PORT}
  Password: {password}
""")
    return procs


def stop(procs):
    for p in reversed(procs):
        if p.poll() is None:
            p.terminate()
            try:
                p.wait(5)
            except subprocess.TimeoutExpired:
                p.kill()


def notify(msg):
    print(msg)
    if shutil.which('notify-send'):
        subprocess.run(['notify-send', 'F1 TV', msg], check=False)


def main():
    firefox = shutil.which('firefox')
    if not firefox:
        raise SystemExit('Firefox not found. Install it, or run this on a computer that has it.')
    secret = read_secret()
    profile = profile_dir()
    before = read_token(profile)
    over_ssh = not os.environ.get('DISPLAY') and not os.environ.get('WAYLAND_DISPLAY')
    procs = start_private_screen() if over_ssh else []
    try:
        print('Opening Firefox on the F1 sign-in page. Sign in there; this waits for the token (Ctrl+C to stop).')
        ff = subprocess.Popen([firefox, '--no-remote', '--profile', profile, '--width', '1280', '--height', '900', LOGIN_URL],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=over_ssh is False)
        if over_ssh:
            procs.insert(1, ff)  # stopped before x11vnc and Xvfb
        end = time.time() + WAIT_MINUTES * 60
        while time.time() < end:
            time.sleep(3)
            t = read_token(profile)
            if not t:
                continue
            # Take a token that's new since we started, or one with plenty of life left
            # (F1 may already have handed out a fresh one from the saved session).
            if t != before or expiry(t) - time.time() > FRESH_HOURS * 3600:
                send(t, secret)
                until = time.strftime('%a %d %b %H:%M', time.localtime(expiry(t)))
                notify(f'Token sent to the dashboard, valid until {until}.'
                       + ('' if over_ssh else ' You can close Firefox.'))
                return
        raise SystemExit(f'No new token after {WAIT_MINUTES} minutes. Did the sign-in finish? Run it again to retry.')
    finally:
        if over_ssh:
            time.sleep(2)  # let Firefox finish writing the session
            stop(procs)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
