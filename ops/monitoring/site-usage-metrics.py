#!/usr/bin/python3
"""Export how much disk each CloudPanel site's files take, as Prometheus textfile metrics.

Only the sites CloudPanel has registered (its SQLite database, read-only) are measured, each in
/home/<user>/htdocs/<domain>, so the labels are CloudPanel's own names and a customer cannot add
series by creating directories. The walk goes through directory handles opened with O_NOFOLLOW
and stays on the site's filesystem: a symlink, a swapped directory or a mount point never leads
it elsewhere, and a hard-linked file counts once. Databases are not included. A site that cannot
be measured is skipped (named on stderr) and the others are still written.

Writes /var/lib/node_exporter/textfile/servero_site_usage.prom atomically. Alloy's unix exporter
(textfile collector) picks the file up. Run once a day by servero-site-usage.timer; the panel
passes the figure to Fakturor through /api/v1/services.

escape() and write_atomic() are kept in step with backup-metrics.py (each script is installed
as one file).
"""
import argparse
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import tempfile
import time

PREFIX = 'servero_site_disk'
DOMAIN = re.compile(r'^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$')
USER = re.compile(r'^[a-z_][a-z0-9_-]{0,31}$')
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def escape(value):
    return str(value).replace('\\', '\\\\').replace('\n', '\\n').replace('"', '\\"')


def registered(db):
    """CloudPanel's sites as (domain, user), only names that are a domain and a Linux user."""
    with sqlite3.connect(f'file:{db}?mode=ro', uri=True) as c:
        rows = c.execute('SELECT domain_name, user FROM site ORDER BY domain_name').fetchall()
    return [(domain, user) for domain, user in rows
            if isinstance(domain, str) and isinstance(user, str) and DOMAIN.match(domain) and USER.match(user) and user != 'clp']


def open_site(home, user, domain):
    """A handle on home/user/htdocs/domain, every step a real directory, never a link."""
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in (user, 'htdocs', domain):
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def allocated(top):
    """Bytes allocated under the directory handle top; depth-first, one open handle per level."""
    info = os.fstat(top)
    device, seen, total = info.st_dev, set(), info.st_blocks * 512
    stack = [(top, os.scandir(top))]
    try:
        while stack:
            fd, entries = stack[-1]
            entry = next(entries, None)
            if entry is None:
                entries.close()
                if fd != top:
                    os.close(fd)
                stack.pop()
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if info.st_dev != device:
                continue
            if stat.S_ISDIR(info.st_mode):
                try:
                    child = os.open(entry.name, DIRECTORY, dir_fd=fd)
                except OSError:
                    continue
                opened = os.fstat(child)
                if opened.st_dev != device or not stat.S_ISDIR(opened.st_mode):
                    os.close(child)
                    continue
                total += opened.st_blocks * 512
                try:
                    stack.append((child, os.scandir(child)))
                except OSError:
                    os.close(child)
                continue
            if info.st_nlink > 1:
                if info.st_ino in seen:
                    continue
                seen.add(info.st_ino)
            total += info.st_blocks * 512
    finally:
        for fd, entries in stack:
            entries.close()
            if fd != top:
                os.close(fd)
    return total


def collect(db, home):
    sites = []
    for domain, user in registered(db):
        try:
            fd = open_site(home, user, domain)
        except OSError as e:
            print(f'{domain}: skipped ({e.strerror})', file=sys.stderr)
            continue
        try:
            sites.append({'site': domain, 'user': user, 'bytes': allocated(fd)})
        except OSError as e:
            print(f'{domain}: skipped ({e.strerror})', file=sys.stderr)
        finally:
            os.close(fd)
    return sites


def render(sites, now):
    lines = [f'# HELP {PREFIX}_bytes Disk allocated to the site\'s files (databases not included).',
             f'# TYPE {PREFIX}_bytes gauge']
    for s in sites:
        lines.append(f'{PREFIX}_bytes{{site="{escape(s["site"])}",user="{escape(s["user"])}"}} {s["bytes"]}')
    lines += [f'# HELP {PREFIX}_metrics_generated_timestamp_seconds Unix time when this file was written.',
              f'# TYPE {PREFIX}_metrics_generated_timestamp_seconds gauge',
              f'{PREFIX}_metrics_generated_timestamp_seconds {now:.0f}']
    return '\n'.join(lines) + '\n'


def write_atomic(target, content):
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=target.parent, prefix='.servero_site_usage.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w') as handle:
            handle.write(content)
        os.chmod(tmp, 0o644)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--cloudpanel-db', type=Path, default=Path('/home/clp/htdocs/app/data/db.sq3'))
    parser.add_argument('--home', type=Path, default=Path('/home'))
    parser.add_argument('--output', type=Path,
                        default=Path('/var/lib/node_exporter/textfile/servero_site_usage.prom'))
    parser.add_argument('--stdout', action='store_true', help='print instead of writing')
    args = parser.parse_args(argv)
    content = render(collect(args.cloudpanel_db, args.home), time.time())
    if args.stdout:
        sys.stdout.write(content)
    else:
        write_atomic(args.output, content)


if __name__ == '__main__':
    main()
