"""Opt-in offline TUI PTY acceptance against an existing isolated session."""
import argparse
import errno
import fcntl
import json
import os
import pathlib
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
import unicodedata

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('root', type=pathlib.Path)
parser.add_argument('session')
args = parser.parse_args()
root = args.root.absolute()
if not root.resolve().is_relative_to(pathlib.Path(tempfile.gettempdir()).resolve()) or not root.name.startswith('atomix-terminal-'):
    parser.error('Use an isolated atomix-terminal-* temporary runtime')
repo = pathlib.Path(__file__).resolve().parent.parent
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
env = dict(os.environ, ATOMIX_ROOT=str(root), ATOMIX_LLM_LOG_ROOT=str(root), TERM='xterm-256color')
child = subprocess.Popen(['node', str(repo / 'dist/cli.js'), '--lang', 'en-US', '-C', str(root / 'workspace'), '--resume', args.session], stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True)
os.close(slave)
transcript = bytearray()
frames = []
ansi = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')

def collect(seconds=0.4):
    data = bytearray()
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            data.extend(chunk)
    transcript.extend(data)
    return data.decode('utf8', errors='replace')

def send(text):
    os.write(master, text.encode())
    return collect()

def command(text):
    send(text)
    return send('\r')

def current_frame():
    raw = transcript.decode('utf8', errors='replace').rsplit('\x1b[G', 1)[-1]
    lines = ansi.sub('', raw).strip('\r\n').splitlines()
    # Ink reflows the Static startup banner on resize. The dynamic frame begins
    # at the workspace status line; scrollback is not part of its height budget.
    starts = [i for i, line in enumerate(lines) if line.startswith('workspace ·')]
    assert starts, 'Missing dynamic status row'
    return lines[starts[-1]:]

def width(line):
    return sum(0 if unicodedata.combining(c) else 2 if unicodedata.east_asian_width(c) in ('W', 'F') else 1 for c in line)

try:
    for _ in range(30):
        collect(0.2)
        if b'Type a message' in transcript:
            break
    assert b'Type a message' in transcript, 'TUI did not start'
    command('/btw')
    assert 'Read-only side chat' in '\n'.join(current_frame())
    send('中文😀DRAFT_END')
    for columns, rows in [(80, 24), (40, 15), (20, 8), (80, 24)]:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', rows, columns, 0, 0))
        os.kill(child.pid, signal.SIGWINCH)
        collect(0.5)
        lines = current_frame()
        assert any('BTW' in line for line in lines), lines
        assert len(lines) < rows, (columns, rows, lines)
        assert all(width(line) <= columns for line in lines), (columns, rows, lines)
        frames.append({'columns': columns, 'rows': rows, 'lines': lines})
    send('\x1b')
    command('/btw')
    assert '中文😀DRAFT_END' in '\n'.join(current_frame()), 'draft lost after closing and reopening'
    send('\x03')
    send('\x03')
    assert child.wait(timeout=10) == 0
    (root / 'tui-resize-result.json').write_text(json.dumps({'passed': True, 'frames': frames}, ensure_ascii=False, indent=2))
    print('TUI_RESIZE_PASS: real PTY resize, bounded frames, draft preservation and exit')
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    os.close(master)
    (root / 'tui-resize-transcript.txt').write_bytes(transcript)
