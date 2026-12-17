import importlib.util,os,tempfile,unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('broker',Path(__file__).with_name('broker.py'))
broker=importlib.util.module_from_spec(spec);spec.loader.exec_module(broker)

VHOST='server {\n  listen 80;\n  server_name jana.cz;\n  return 301 https://$host$request_uri;\n}\nserver {\n  listen 443 ssl;\n  server_name jana.cz;\n  location / { try_files $uri /index.php; }\n}\n'

class SuspensionTests(unittest.TestCase):
 def test_every_server_block_answers_503_with_the_sites_internal_page(self):
  config=broker.suspension_config(VHOST,'jana.cz')
  # The page itself is served, and a certificate challenge still reaches the site so its certificate renews while suspended.
  self.assertEqual(config.count('if ($uri = /__serveros_suspended.html) { break; }'),2)
  self.assertEqual(config.count('if ($uri !~ "^/\\.well-known/acme-challenge/[A-Za-z0-9_-]+$") { return 503; }'),2)
  self.assertEqual(config.count('error_page 503 /__serveros_suspended.html;'),2)
  self.assertIn('root /var/www/serveros-suspended/jana.cz; internal;',config)
  self.assertIn('X-Robots-Tag "noindex" always',config)
  # The original directives stay, so a resume can restore the file unchanged.
  self.assertIn('location / { try_files $uri /index.php; }',config)

 def test_the_notice_is_checked_again_and_escaped_on_the_page(self):
  notice=broker.notice_of({'notice':{'message':'Neuhrazeno‮<script>alert(1)</script>\nzaplaťte','invoice':'FA-2027/0042'}})
  self.assertEqual(notice['invoice'],'FA-2027/0042')
  self.assertNotIn('‮',notice['message'])
  self.assertNotIn('\n',notice['message'])
  page=broker.render_page(notice)
  self.assertNotIn('<script>',page)
  self.assertIn('&lt;script&gt;',page)
  self.assertIn('FA-2027/0042',page)
  self.assertEqual(broker.notice_of({'notice':{'message':'','invoice':'<b>'}}),{'message':'Služba je dočasně pozastavená.','invoice':''})
  self.assertEqual(broker.notice_of({}),{'message':'Služba je dočasně pozastavená.','invoice':''})

 def test_the_page_is_written_readable_for_nginx(self):
  with tempfile.TemporaryDirectory() as folder:
   original=broker.SUSPENDED_ROOT
   broker.SUSPENDED_ROOT=Path(folder)
   try:
    broker.write_page('jana.cz',{'message':'Neuhrazeno.','invoice':''})
    page=Path(folder)/'jana.cz'/'__serveros_suspended.html'
    self.assertTrue(page.is_file())
    self.assertEqual(oct(os.stat(page).st_mode&0o777),'0o644')
    self.assertIn('Neuhrazeno.',page.read_text())
   finally:
    broker.SUSPENDED_ROOT=original

if __name__=='__main__':unittest.main()
