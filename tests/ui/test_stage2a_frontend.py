"""Overview front end: static checks on the five new files and the main flow through the test-only stub.

The browser walk-through lives in tests/ui/js/stage2a_e2e.mjs and the module unit tests in
tests/ui/js/test_stage2a_modules.mjs (both run with Node, outside scripts/test).
"""
import http.client
import json
import re
import tempfile
import time
import unicodedata
import unittest
import uuid

from ttenv import SRC
import stage2a_stub
from test_dashboard_api import EN_UNITS

STATIC = SRC / 'tt' / 'ui' / 'static'
NEW = ('dashboard.css', 'router.js', 'live.js', 'dashboard.js', 'projects.js')
# Words that must never reach the screen; checked against the Chinese strings in the modules.
TECH = re.compile(r'state=|wait_for|term_idle|runner|draft_rev|body_hash|sha256|\bbytes?\b|\bKB\b|needs_migration|'
                  r'too_many|catalog_missing|\[A-Za-z')
CJK = re.compile(r'[一-鿿]')
LITERAL = re.compile(r"'([^'\n]*)'|`([^`]*)`")


class StaticTests(unittest.TestCase):
    def test_files_stay_local_plain_and_safe(self):
        for name in NEW:
            text = (STATIC / name).read_text(encoding='utf-8')
            with self.subTest(file=name):
                self.assertNotRegex(text, r'https?://(?!www\.w3\.org/2000/svg)')
                self.assertNotIn('@import', text)
                self.assertNotIn('innerHTML', text)
                self.assertNotIn('insertAdjacentHTML', text)
                bad = [hex(ord(c)) for c in text if unicodedata.category(c) in ('So', 'Cf', 'Cs', 'Zl', 'Zp')]
                self.assertEqual(bad, [])
                for match in LITERAL.finditer(text):
                    literal = match.group(1) or match.group(2) or ''
                    if CJK.search(literal):
                        self.assertNotRegex(literal, TECH)
                        self.assertNotRegex(literal, EN_UNITS)

    def test_css_has_bauhaus_pixel_tokens_themes_and_reduced_motion(self):
        for css_name in ('dashboard.css', 'app.css'):
            css = (STATIC / css_name).read_text(encoding='utf-8')
            with self.subTest(file=css_name):
                for token in ('--bg-canvas', '--font-pix', 'Cubic 11', 'bauhaus-light', 'bauhaus-dark'):
                    self.assertIn(token, css)
                self.assertIn('prefers-reduced-motion: reduce', css)
        html = (STATIC / 'index.html').read_text(encoding='utf-8')
        self.assertIn('id="themeToggle"', html)
        self.assertIn('data-theme="bauhaus-light"', html)
        for name in NEW:
            text = (STATIC / name).read_text(encoding='utf-8')
            self.assertNotIn('平行', text)


class StubFlowTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.stub = stage2a_stub.Stub(stage2a_stub.seed(folder.name)).start()
        self.addCleanup(self.stub.stop)

    def request(self, method, path, body=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.stub.server.server_port, timeout=5)
        self.addCleanup(conn.close)
        headers = {'Content-Type': 'application/json'} if body is not None else {}
        conn.request(method, path, json.dumps(body) if body is not None else None, headers)
        r = conn.getresponse()
        return r, r.read()

    def test_pages_and_modules_are_served_with_csp(self):
        for path in ('/', '/dashboard.css', '/router.js', '/live.js', '/dashboard.js', '/projects.js',
                     '/stage2a_preview.js', '/fonts/Cubic_11.woff2'):
            with self.subTest(path=path):
                r, raw = self.request('GET', path)
                self.assertEqual(r.status, 200)
                self.assertIn("default-src 'self'", r.getheader('Content-Security-Policy'))
                self.assertTrue(raw)
                if path.endswith('.woff2'):
                    self.assertEqual(r.getheader('Content-Type'), 'font/woff2')
                    self.assertTrue(raw.startswith(b'wOF2'))

    def test_create_project_shows_on_overview(self):
        r, raw = self.request('GET', '/api/dashboard?days=7')
        self.assertEqual(r.status, 200)
        before = json.loads(raw)
        self.assertEqual(before['summary']['needs_owner'], 2)
        self.assertNotIn('epsilon', [p['id'] for p in before['projects']])
        r, raw = self.request('POST', '/api/projects', dict(request_id=str(uuid.uuid4()), id='epsilon', label='新專案'))
        self.assertEqual(r.status, 201)
        self.assertTrue(json.loads(raw)['bind_command'].startswith('track project bind epsilon '))
        r, raw = self.request('POST', '/api/projects', dict(request_id=str(uuid.uuid4()), id='epsilon'))
        self.assertEqual((r.status, json.loads(raw)['code']), (409, 'exists'))
        after = json.loads(self.request('GET', '/api/dashboard?days=7')[1])
        self.assertIn('epsilon', [p['id'] for p in after['projects']])
        self.assertNotEqual(after['data_rev'], before['data_rev'])
        for _ in range(50):  # the watcher notices the write within one tick
            poll = json.loads(self.request('GET', '/api/events/poll?since=' + before['data_rev'])[1])
            if poll['changed']:
                break
            time.sleep(.05)
        self.assertEqual(poll, dict(changed=True, rev=after['data_rev']))

    def test_full_server_answers_503_for_streams(self):
        self.stub.full = True
        r, _ = self.request('HEAD', '/api/events')
        self.assertEqual(r.status, 503)
        r, raw = self.request('GET', '/api/events')
        self.assertEqual((r.status, json.loads(raw)['code']), (503, 'too_many_streams'))


if __name__ == '__main__':
    unittest.main()
