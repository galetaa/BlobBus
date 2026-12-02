"""Recover a lost Linux control channel for the disposable coursework demo.

Only invoked under the coursework lifecycle lock, after the normal stop
command failed. A pidfd pins the process being inspected; a recycled PID is
never a signal target. No port-based kills or Docker operations here.
"""
import json
import os
import re
import select
import signal
import stat
import sys
from pathlib import Path


class RecoveryError(Exception):
    pass


def require_private(path, directory=False):
    info = path.lstat()
    valid_type = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not valid_type or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RecoveryError('UNSAFE_COURSEWORK_RECOVERY_STATE')
    if directory and path.resolve() != path:
        raise RecoveryError('UNSAFE_COURSEWORK_RECOVERY_STATE')
    return info


def marker(directory):
    path = directory / 'apps/launcher.json'
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 4096:
                raise RecoveryError('UNSAFE_COURSEWORK_RECOVERY_STATE')
            raw = file.read(4097)
    except FileNotFoundError:
        return None
    try:
        value = json.loads(raw)
        if (len(raw) > 4096 or set(value) != {'version', 'instance', 'pid', 'port', 'token'}
                or type(value['version']) is not int or value['version'] != 1
                or type(value['pid']) is not int or not 1 <= value['pid'] <= 2**31 - 1
                or type(value['port']) is not int or not 1 <= value['port'] <= 65535
                or not re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', value['instance'], re.I)
                or not re.fullmatch(r'[0-9a-f]{64}', value['token'])):
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise RecoveryError('INVALID_COURSEWORK_LAUNCHER_RECORD') from None
    return value, (info.st_dev, info.st_ino, raw, info.st_mtime_ns)


def exited(fd, timeout=0):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    return bool(poll.poll(round(timeout * 1000)))


def same_path(left, right):
    return bool(left) and Path(left).is_absolute() and Path(left).resolve() == right


def classify(pid, fd, repo, directory):
    """Return a role only for an exact local-demo process in this installation."""
    if exited(fd):  # includes zombies; kill(pid, 0) would claim they are alive
        return None
    proc = Path('/proc') / str(pid)
    try:
        if proc.stat().st_uid != os.getuid():
            return None
        argv = (proc / 'cmdline').read_bytes().decode(errors='surrogateescape').rstrip('\0').split('\0')
        if len(argv) < 3 or exited(fd):
            return None
        script = argv[1]
        # Do not read unrelated processes' environments.
        roles = {
            'packages/ops/src/dev.ts': 'launcher',
            'apps/dashboard/dist/cli.js': 'dashboard',
            'apps/demo-producer/dist/cli.js': 'producer',
            'apps/demo-consumer/dist/cli.js': 'consumer',
            'apps/reader/dist/cli.js': 'reader',
            'apps/publisher/dist/cli.js': 'publisher',
        }
        role = next((role for path, role in roles.items() if script == path or script.endswith('/' + path)), None)
        if not role:
            return None
        if role == 'launcher' and argv[2] != 'serve':
            return None
        if role == 'dashboard' and argv[2:] != ['serve-ui']:
            return None
        module_actions = {
            'producer': ('serve', 'dispatch-worker', 'sign-worker'),
            'consumer': ('worker',),
            'reader': ('serve', 'worker', 'archive-worker'),
            'publisher': ('serve', 'dispatch-worker', 'archive-worker'),
        }
        if role in module_actions and argv[2] not in module_actions[role]:
            return None
        env = dict(item.split('=', 1) for item in (proc / 'environ').read_bytes().decode(errors='surrogateescape').split('\0') if '=' in item)
        if role == 'launcher':
            if not same_path(env.get('BB_INFRA_STATE_DIR'), directory.parent):
                return None
            args = argv[3:]
            if args[:1] == ['--']:
                args = args[1:]
            if args != ['--profile', 'local-demo', '--json'] or (env.get('BB_CONFIG_FILE') and not same_path(env['BB_CONFIG_FILE'], directory / 'modules/profile.json')) or env.get('BB_ENV', 'local-demo') != 'local-demo':
                raise RecoveryError('UNVERIFIED_COURSEWORK_LAUNCHER')
        elif role == 'dashboard':
            if not same_path(env.get('BB_CONTROL_DB_URL_FILE'), directory / 'credentials/control.url'):
                return None
            if env.get('BB_SUPERVISED') != '1' or env.get('BB_PROFILE') != 'local-demo' or not same_path(env.get('BB_SESSION_KEY_FILE'), directory / 'apps/session.key'):
                raise RecoveryError('UNVERIFIED_COURSEWORK_CHILD')
        elif role == 'producer' and argv[2] == 'serve':
            if not same_path(env.get('BB_JOB_AUTH_DB_URL_FILE'), directory / 'credentials/job_auth.url'):
                return None
            if env.get('BB_SUPERVISED') != '1' or not same_path(env.get('BB_JOB_SERVICE_KEY_FILE'), directory / 'apps/job-service.key') or argv[3:5] != ['--db', str(directory / 'apps/producer.sqlite')]:
                raise RecoveryError('UNVERIFIED_COURSEWORK_CHILD')
        else:
            if not same_path(env.get('BB_APP_MANIFEST_FILE'), directory / 'modules/application.json'):
                return None
            if env.get('BB_SUPERVISED') != '1':
                raise RecoveryError('UNVERIFIED_COURSEWORK_CHILD')
            if role in ('reader', 'publisher') and not same_path(env.get('BB_' + role.upper() + '_DB_URL_FILE'), directory / ('credentials/' + role + '.url')):
                raise RecoveryError('UNVERIFIED_COURSEWORK_CHILD')
            if role == 'consumer' and not same_path(env.get('BB_CONSUMER_SQLITE'), directory / 'apps/consumer.sqlite'):
                raise RecoveryError('UNVERIFIED_COURSEWORK_CHILD')
            if role == 'producer' and argv[3:5] != ['--db', str(directory / 'apps/producer.sqlite')]:
                raise RecoveryError('UNVERIFIED_COURSEWORK_CHILD')
        if Path(os.readlink(proc / 'exe')).name.removesuffix(' (deleted)') not in ('node', 'nodejs'):
            raise RecoveryError('COURSEWORK_PROCESS_IDENTITY_UNAVAILABLE')
        cwd = Path(os.readlink(proc / 'cwd'))
        expected = next(path for path, kind in roles.items() if kind == role)
        if cwd.resolve() != repo or (cwd / script).resolve() != repo / expected:
            raise RecoveryError('COURSEWORK_PROCESS_FROM_OTHER_CHECKOUT')
        return None if exited(fd) else role
    except (FileNotFoundError, ProcessLookupError):
        if exited(fd):
            return None
        raise RecoveryError('COURSEWORK_PROCESS_IDENTITY_UNAVAILABLE') from None
    except PermissionError:
        raise RecoveryError('COURSEWORK_PROCESS_IDENTITY_UNAVAILABLE') from None


def processes(repo, directory):
    """Keep open pidfds for positively identified processes, close all others."""
    found = []
    try:
        for path in Path('/proc').iterdir():
            if not path.name.isdecimal():
                continue
            pid = int(path.name)
            if pid == os.getpid():
                continue
            try:
                # Avoid opening handles to other users' processes.
                if path.stat().st_uid != os.getuid():
                    continue
                fd = os.pidfd_open(pid)
            except (FileNotFoundError, ProcessLookupError):
                continue
            try:
                role = classify(pid, fd, repo, directory)
                if role:
                    found.append((pid, fd, role))
                    fd = None
            finally:
                if fd is not None:
                    os.close(fd)
        return found
    except BaseException:
        for _, fd, _ in found:
            os.close(fd)
        raise


def stop_verified(fd, grace):
    if exited(fd):
        return
    try:
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        if not exited(fd, grace):
            # This is the verified, disposable demo process, not a PID/port
            # guess. Give its shutdown handler a chance before escalation.
            print('[coursework] Verified process is still running after SIGTERM. Sending SIGKILL.', flush=True)
            signal.pidfd_send_signal(fd, signal.SIGKILL)
            if not exited(fd, 5):
                raise RecoveryError('COURSEWORK_VERIFIED_PROCESS_STOP_PENDING')
    except ProcessLookupError:
        return


def recover(repo, directory, grace=40):
    require_private(directory, True)
    require_private(directory / 'apps', True)
    saved = marker(directory)
    if not saved:
        return 'ALREADY_STOPPED'
    record, identity = saved
    # An unexpected replacement record, or another live launcher for the
    # same installation, indicates a concurrent operation: do not clean it.
    candidates = processes(repo, directory)
    try:
        launchers = [(pid, fd) for pid, fd, role in candidates if role == 'launcher' and not exited(fd)]
        if any(pid != record['pid'] for pid, _ in launchers) or len(launchers) > 1:
            raise RecoveryError('COURSEWORK_CONCURRENT_LAUNCHER')
        current = marker(directory)
        if current is not None and current != saved:
            raise RecoveryError('COURSEWORK_LAUNCHER_RECORD_CHANGED')
        if launchers:
            # For v1 records there is no stored process start tick. Ensure
            # the recorded process was already alive when the record was
            # published (Linux boot time is rounded to seconds).
            pid, fd = launchers[0]
            try:
                proc_stat = (Path('/proc') / str(pid) / 'stat').read_text()
                start_ticks = int(proc_stat.rsplit(')', 1)[1].split()[19])
                boot = next(int(line.split()[1]) for line in Path('/proc/stat').read_text().splitlines() if line.startswith('btime '))
                start = boot + start_ticks / os.sysconf('SC_CLK_TCK')
                if start > identity[3] / 1e9 + 2:
                    raise RecoveryError('COURSEWORK_CONCURRENT_LAUNCHER')
            except (FileNotFoundError, ProcessLookupError):
                if not exited(fd):
                    raise
            if not exited(fd):
                print('[coursework] Control channel unavailable. Stopping the verified launcher.', flush=True)
                stop_verified(fd, grace)
        else:
            print('[coursework] Previous launcher is no longer running. Restoring service state.', flush=True)
    finally:
        for _, fd, _ in candidates:
            os.close(fd)
    # The supervisor normally closes both children, including on IPC loss.
    # A failed/hard shutdown can leave an orphan; only the exact supervised
    # children of this fixture (state-specific files + CLI + checkout) qualify.
    for attempt in range(3):
        candidates = processes(repo, directory)
        try:
            if any(role == 'launcher' and not exited(fd) for _, fd, role in candidates):
                raise RecoveryError('COURSEWORK_CONCURRENT_LAUNCHER')
            children = [fd for _, fd, role in candidates if role != 'launcher' and not exited(fd)]
            if not children:
                break
            if attempt == 2:
                raise RecoveryError('COURSEWORK_CHILD_STOP_PENDING')
            for fd in children:
                stop_verified(fd, min(grace, 10))
        finally:
            for _, fd, _ in candidates:
                os.close(fd)
    current = marker(directory)
    if current:
        if current != saved:
            raise RecoveryError('COURSEWORK_LAUNCHER_RECORD_CHANGED')
        (directory / 'apps/launcher.json').unlink()
    return 'RECOVERED'


def main():
    try:
        if sys.platform != 'linux' or not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
            raise RecoveryError('COURSEWORK_RECOVERY_REQUIRES_LINUX_PIDFD')
        if len(sys.argv) != 2:
            raise RecoveryError('INVALID_COURSEWORK_RECOVERY_ARGUMENTS')
        directory = Path(sys.argv[1])
        if directory != Path.home().resolve() / '.local/state/blobbus-coursework/local-demo':
            raise RecoveryError('COURSEWORK_STATE_MISMATCH')
        require_private(directory.parent, True)
        outcome = recover(Path(__file__).resolve().parents[3], directory)
        print('[coursework] launcher: ' + outcome, flush=True)
    except RecoveryError as error:
        print('[coursework] ' + str(error), file=sys.stderr)
        return 4
    except (OSError, ValueError, StopIteration, IndexError):
        print('[coursework] COURSEWORK_RECOVERY_FAILED', file=sys.stderr)
        return 4
    return 0


if __name__ == '__main__':
    sys.exit(main())
