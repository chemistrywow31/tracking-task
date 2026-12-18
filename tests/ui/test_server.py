import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
from ttenv import BIN, EXAMPLES, FIXTURES, SRC, load  # noqa: E402,F401

UI = SRC/'tt'/'ui'
SERVER = load('server')


class HTTPTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-',dir='/tmp')
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.args = [str(BIN/'serve'),'--state-root',str(self.root)]
        (self.root/'tasks.sqlite3').mkdir()
        self.start()

    def start(self):
        self.process = subprocess.Popen(self.args+['--fixtures'],cwd='/',stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        line = self.process.stdout.readline().decode()
        self.assertRegex(line,r'^http://127\.0\.0\.1:\d+/\n$')
        self.port = int(line.split(':')[-1][:-2])
        self.assertNotIn(self.port, SERVER['BANNED'])
        self.addCleanup(self.stop)

    def stop(self):
        if self.process.poll() is None:
            result = subprocess.run(self.args+['--stop'],capture_output=True,timeout=8)
            self.assertEqual(result.returncode,0,result.stderr)
        out,err = self.process.communicate(timeout=5)
        self.assertEqual((out,err),(b'',b''))

    def request(self,method,path,headers=(),body=None):
        client = http.client.HTTPConnection('127.0.0.1',self.port,timeout=4)
        try:
            client.putrequest(method,path,skip_host=True)
            for name,value in headers:
                client.putheader(name,value)
            client.endheaders(body)
            r = client.getresponse()
            self.assertEqual(r.getheader('X-Content-Type-Options'),'nosniff')
            self.assertEqual(r.getheader('Content-Security-Policy'),SERVER['CSP'])
            return r.status,r.read()
        finally:
            client.close()

    def test_headers_and_instance(self):
        host = '127.0.0.1:'+str(self.port)
        h = [('Host',host)]
        code,html = self.request('GET','/',h)
        self.assertEqual(code,200)
        token = re.search(rb'name="csrf" content="([^"]+)"',html)[1].decode()
        self.assertEqual(self.request('GET','/api/tasks',[('Host','wrong')])[0],403)
        self.assertEqual(self.request('GET','/',h+h)[0],403)
        self.assertEqual(self.request('GET','/../server.py',h)[0],404)
        headers = h+[('Origin','http://'+host),('X-CSRF-Token',token),('Content-Type','application/json'),('Content-Length','2')]
        for index,replacement,expected in [(1,None,403),(1,('Origin','http://localhost:'+str(self.port)),403),
                (2,None,403),(2,('X-CSRF-Token','old'),403),(3,('Content-Type','text/plain'),415),
                (4,None,411),(4,('Content-Length','262145'),413)]:
            altered = headers.copy()
            altered.pop(index)
            if replacement:
                altered.append(replacement)
            self.assertEqual(self.request('POST','/api/drafts',altered,b'{}')[0],expected)
        for header in headers:
            self.assertIn(self.request('POST','/api/drafts',headers+[header],b'{}')[0],(400,403,415))
        count = len(json.loads(self.request('GET','/api/tasks',h)[1])['tasks'])
        self.assertEqual(count,20)
        second = subprocess.run(self.args+['--fixtures'],capture_output=True)
        self.assertNotEqual(second.returncode,0)
        self.assertFalse(second.stdout)
        record = self.root/'ui-instance.json'
        original = record.read_bytes()
        info = json.loads(original)
        info['pid'] = os.getpid()
        try:
            record.write_text(json.dumps(info))
            self.assertNotEqual(subprocess.run(self.args+['--stop'],capture_output=True).returncode,0)
        finally:
            record.write_bytes(original)
        self.stop()
        self.start()
        self.assertNotIn(token.encode(),self.request('GET','/',[('Host',f'localhost:{self.port}')])[1])

    def test_font_woff2_asset_serving(self):
        host = '127.0.0.1:' + str(self.port)
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            client.putrequest('GET', '/fonts/Cubic_11.woff2', skip_host=True)
            client.putheader('Host', host)
            client.endheaders()
            r = client.getresponse()
            raw = r.read()
            self.assertEqual(r.status, 200)
            self.assertEqual(r.getheader('Content-Type'), 'font/woff2')
            self.assertNotIn('charset', (r.getheader('Content-Type') or '').lower())
            self.assertEqual(r.getheader('X-Content-Type-Options'), 'nosniff')
            self.assertEqual(r.getheader('Cache-Control'), 'no-cache')  # static: kept, revalidated by ETag (PR-4b)
            self.assertRegex(r.getheader('ETag'), r'^"[0-9a-f]+-[0-9a-f]+"$')
            self.assertEqual(r.getheader('Content-Security-Policy'), SERVER['CSP'])
            self.assertTrue(raw.startswith(b'wOF2'))
        finally:
            client.close()
        self.assertEqual(self.request('GET', '/fonts/Cubic_11.woff2?v=1', [('Host', host)])[0], 404)
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            client.putrequest('GET', '/favicon.svg', skip_host=True)
            client.putheader('Host', host)
            client.endheaders()
            r = client.getresponse()
            raw = r.read()
            self.assertEqual(r.status, 200)
            self.assertEqual(r.getheader('Content-Type'), 'image/svg+xml')
            self.assertEqual(r.getheader('Content-Security-Policy'), SERVER['CSP'])
            self.assertIn(b'<svg', raw)
        finally:
            client.close()

    def test_forbidden_port_retry(self):
        first,second = Mock(server_port=6379),Mock(server_port=42000)
        bind = SERVER['bind']
        with patch.dict(bind.__globals__,_Server=Mock(side_effect=[first,second]) ) as namespace:
            self.assertIs(bind(),second)
            for call in namespace['_Server'].call_args_list:
                self.assertEqual(call.args[0],('127.0.0.1',0))
        first.server_close.assert_called_once()
