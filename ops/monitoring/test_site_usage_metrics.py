import importlib.util
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('site_usage_metrics', HERE / 'site-usage-metrics.py')
usage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usage)


class SiteUsageMetricsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / 'home'
        self.db = self.root / 'db.sq3'
        with sqlite3.connect(self.db) as c:
            c.execute('CREATE TABLE site (id INTEGER PRIMARY KEY, domain_name TEXT, user TEXT)')

    def tearDown(self):
        self.tmp.cleanup()

    def register(self, user, domain):
        with sqlite3.connect(self.db) as c:
            c.execute('INSERT INTO site (domain_name, user) VALUES (?, ?)', (domain, user))

    def site(self, user, domain, files, registered=True):
        root = self.home / user / 'htdocs' / domain
        root.mkdir(parents=True)
        for name, size in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'x' * size)
        if registered:
            self.register(user, domain)
        return root

    def measured(self):
        return {s['site']: s for s in usage.collect(self.db, self.home)}

    def test_only_sites_cloudpanel_knows_are_measured_and_links_never_count(self):
        root = self.site('jana', 'jana.cz', {'index.php': 5000, 'wp-content/uploads/a.jpg': 200000})
        self.site('jana', 'victim.cz', {'big.bin': 400000}, registered=False)
        outside = self.root / 'elsewhere'
        outside.mkdir()
        (outside / 'huge.bin').write_bytes(b'x' * 900000)
        os.symlink(outside, root / 'linked')
        os.link(root / 'index.php', root / 'same.php')

        sites = self.measured()

        self.assertEqual(['jana.cz'], list(sites))
        self.assertEqual('jana', sites['jana.cz']['user'])
        self.assertGreaterEqual(sites['jana.cz']['bytes'], 205000)
        self.assertLess(sites['jana.cz']['bytes'], 400000)

    def test_a_swapped_htdocs_or_a_name_that_is_no_domain_is_skipped_and_the_others_still_counted(self):
        self.site('jana', 'jana.cz', {'a': 10})
        (self.home / 'petr').mkdir(parents=True)
        os.symlink(self.root, self.home / 'petr' / 'htdocs')
        self.register('petr', 'petr.cz')
        self.register('eva', 'x"} 1\nfake_metric{a="b')
        self.register('eva', 'missing.cz')

        self.assertEqual(['jana.cz'], list(self.measured()))

    def test_the_textfile_names_each_site_and_when_it_was_written(self):
        self.site('petr', 'petr.cz', {'a': 10})
        text = usage.render(usage.collect(self.db, self.home), 1700000000)

        self.assertIn('# TYPE servero_site_disk_bytes gauge', text)
        self.assertRegex(text, r'servero_site_disk_bytes\{site="petr\.cz",user="petr"\} \d+\n')
        self.assertIn('servero_site_disk_metrics_generated_timestamp_seconds 1700000000\n', text)

    def test_it_writes_atomically_and_readable_by_the_exporter(self):
        self.site('jana', 'jana.cz', {'a': 10})
        out = self.root / 'textfile' / 'servero_site_usage.prom'

        usage.main(['--cloudpanel-db', str(self.db), '--home', str(self.home), '--output', str(out)])

        self.assertIn('site="jana.cz"', out.read_text())
        self.assertEqual(0o644, out.stat().st_mode & 0o777)
        self.assertEqual(['servero_site_usage.prom'], [p.name for p in out.parent.iterdir()])


if __name__ == '__main__':
    unittest.main()
