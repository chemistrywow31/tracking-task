"""store.scan: no false positives on hashes, UUIDs, slug ids or mail-shaped text; no misses on Bearer, *_token=, URL credentials.
Fake strings only: no real token, no real address."""
import unittest
from ttenv import load  # noqa: F401  (sandbox check + src on sys.path)

store = load('store')
SHA = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0'        # 40-hex, no 0+8-digit run: isolates the long-token rule
SHA_DIGITS = '0123456789abcdef0123456789abcdef01234567'  # 40-hex whose digit run used to look like a phone number

NOT_SECRET = ('merged ' + SHA, 'merged ' + SHA_DIGITS, 'merged ' + SHA_DIGITS[:12],
              'fix-receipt: ' + SHA + ' (supersedes ' + SHA[:7] + ')',
              'request ' + '-'.join(('3f2a9c1e', '7b4d', '4e8a', '9c2f', '1a2b3c4d5e6f')),
              'brief cc-dev-svcreq-26-pagecss-20261211',
              'remote ' + 'git' + '@github.example:org/repo.git', 'asset icon' + '@2x.png',
              'see https://example.invalid/org/repo/pull/12', 'token budget 40k', 'use a bearer token', 'max_tokens=4096',
              'basic authentication flow', 'secret-scan: done', 'tokens: 40k', 'token_limit=40k', 'password-reset: done',
              'authorization: pending owner', 'see cc-dev-svcreq-26-pagecss-20261211-v2x.md',
              'see https://example.invalid/x?max_tokens=4096', 'Basic Authentication flow',
              'origin=' + 'git' + '@github.example:org/repo.git')
SECRET = ('Bearer FAKEfake0000fake', 'Bearer ABCDEFGHIJKLMNOP', 'Bearer FAKE-fake0000fake1234', 'x-api-key: FAKE',
          'Authorization: ' + 'Bearer ' + 'FAKEfake0000fake', 'Authorization: ' + 'Basic ' + 'RkFLRTpGQUtF',
          'access_token=FAKE', 'client_secret=FAKE', 'api-key: FAKE', 'passwd=FAKE',
          'https://example.invalid/x?auth=FAKE', 'https://example.invalid/x?client_secret=FAKE',
          'https://example.invalid/x?secret_key=FAKE', 'https://example.invalid/x?accessToken=FAKE')
STILL_BLOCKED = ('token: abc', 'sk-' + 'x' * 16, 'ghp_' + 'a1' * 10, 'ghp_' + 'a1' * 10 + '.md', 'x' + 'a1b2' * 9,
                 'a1b2c3d4e5f60718293a4b5c6d7e8f90', 'someone' + '@example.invalid', 'ping ' + 'someone' + '@example.invalid: hi',
                 '0912' + '-345-678', 'https://' + 'u:p' + '@example.invalid/', 'https://example.invalid/?sig=x',
                 'https://example.invalid/x?access-token=FAKE', '-----BEGIN ' + 'RSA PRIVATE KEY-----',
                 'tel-' + '0912' + '-345-678', 'tag-me-' + '0912' + '345678',  # a phone number glued to words is not a slug id
                 'cc-dev-svcreq-26-pagecss-20261211-v2x.mdx', 'cc-dev-svcreq-26-pagecss-20261211-v2x.md5',
                 'password=123456', 'api_key=1234567890123',
                 'someone' + '@example.invalid:請回覆', 'cc ' + 'someone' + '@example.invalid:hi',
                 'tel0912345678', 'ID_0912345678',
                 'fake-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx')


class ScanAlignment(unittest.TestCase):
    def test_not_secret(self):
        self.assertEqual([s for s in NOT_SECRET if store['scan'](s)], [])

    def test_secret(self):
        self.assertEqual([s for s in SECRET if not store['scan'](s)], [])

    def test_still_blocked(self):
        self.assertEqual([s for s in STILL_BLOCKED if not store['scan'](s)], [])

    def test_one_issue_per_kind_per_line(self):  # tests/ui/test_store.py:40-44 counts issue lines
        self.assertEqual([i['line'] for i in store['scan']('a' + '@sample.test\n' + '0912' + '-345-678\nsk-' + 'x' * 16)], [1, 2, 3])


if __name__ == '__main__':
    unittest.main()
