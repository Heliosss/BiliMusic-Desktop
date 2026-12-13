import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cnb_release
import publish_release


class CnbReleaseTest(unittest.TestCase):
    def test_only_published_files_are_advertised(self):
        name = 'BiliMusic_new.exe'
        installer, unchanged = {'file': name}, {'file': 'old.apk'}
        ota = {'url': 'https://example.org/' + name}
        cnb_release.advertise(dict(version='0.6.0', assets=[dict(name=name, binary=True)],
                                   manifest=dict(platforms=[installer, unchanged]), updater=dict(platforms={'win': ota})))
        self.assertEqual(installer['cnbUrl'], cnb_release.PUBLIC + 'v0.6.0/' + name)
        self.assertEqual(ota['cnbUrl'], installer['cnbUrl'])
        self.assertNotIn('cnbUrl', unchanged)

    def test_pull_requires_digest_before_skipping_sftp(self):
        name = 'BiliMusic_new.apk'
        asset = dict(name=name, size=4, sha256=hashlib.sha256(b'good').hexdigest(),
                     cnbUrl=cnb_release.mirror_url('0.6.0', name))
        for data in [b'good', b'fake']:
            with tempfile.TemporaryDirectory() as work, patch.object(publish_release.subprocess, 'run') as run:
                (Path(work) / 'assets').mkdir()
                run.side_effect = lambda *args, **kwargs: kwargs['stdout'].write(data)
                result = publish_release.remote_release_inputs(work, 'inspect', [asset])
                self.assertEqual(result['ready'], [name] if data == b'good' else [])
