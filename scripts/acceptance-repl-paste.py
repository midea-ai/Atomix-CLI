"""Opt-in real PTY regression: closing BTW and a main command in one paste."""
import argparse
import errno
import os
import pathlib
import pty
import select
import signal
import subprocess
import tempfile
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('root', type=pathlib.Path)
parser.add_argument('session')
parser.add_argument('--single-paste', action='store_true', help='Open, close and exit in one terminal write')
args = parser.parse_args()
root = args.root.absolute()
if not root.resolve().is_relative_to(pathlib.Path(tempfile.gettempdir()).resolve()) or not root.name.startswith('atomix-terminal-'):
    parser.error('Use an isolated atomix-terminal-* runtime under the system temporary directory')
repo = pathlib.Path(__file__).resolve().parent.parent
master, slave = pty.openpty()
env = dict(os.environ, ATOMIX_ROOT=str(root), ATOMIX_LLM_LOG_ROOT=str(root), TERM='xterm-256color')
child = subprocess.Popen(['node', str(repo / 'dist/cli.js'), '--basic', '--lang', 'en-US',
                          '-C', str(root / 'workspace'), '--resume', args.session],
                         stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True)
os.close(slave)
transcript = bytearray()

def read_until(marker, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if marker in transcript:
            return
        if select.select([master], [], [], 0.2)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            transcript.extend(chunk)
    raise AssertionError('Missing terminal marker: ' + repr(marker))

try:
    read_until(b'ready; /help')
    if args.single_paste:
        os.write(master, b'/btw --list\r/btw --close\r/exit\r')
    else:
        os.write(master, b'/btw --list\r')
        read_until(b'Read-only side chat] >')
        os.write(master, b'/btw --close\r/exit\r')
    read_until(b'bye')
    assert child.wait(timeout=10) == 0
    assert b'Close BTW before' not in transcript
    print('REPL_PASTE_PASS: pasted commands changed focus and exited cleanly')
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    os.close(master)
    (root / 'repl-paste-transcript.txt').write_bytes(transcript)
