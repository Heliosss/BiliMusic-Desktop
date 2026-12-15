import hashlib
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ohos
import publish_release
import release_build
import release_ohos_toolchain


class HarmonyCloudTests(unittest.TestCase):
    def test_hvigor_uses_a_node_installation_with_npm(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            studio = root / 'deveco'
            sdk = studio / 'sdk/default/openharmony'
            clang = sdk / 'native/llvm/bin/clang'
            clang.parent.mkdir(parents=True)
            clang.touch()
            bin_dir = studio / 'tools/node/bin'
            bin_dir.mkdir(parents=True)
            (bin_dir / 'node').touch()
            configured = {'DEVECO_HOME': str(studio), 'JAVA_HOME': str(root / 'jdk'), 'PATH': '/usr/bin'}
            with patch.object(ohos, 'BASE', root / 'build'), patch.dict(os.environ, configured, clear=True):
                env, _ = ohos.sdk_env('aarch64')
                self.assertNotIn(str(bin_dir.resolve()), env['PATH'].split(os.pathsep))
                self.assertEqual(env['JAVA_HOME'], configured['JAVA_HOME'])
                (bin_dir / 'npm').touch()
                env, _ = ohos.sdk_env('aarch64')
                self.assertIn(str(bin_dir.resolve()), env['PATH'].split(os.pathsep))

    def test_sftp_requires_pinned_filename_and_checksum(self):
        data = b'official archive'
        pin = {'filename': 'deveco-cli-macos-arm64-v26.0.0.105-arm64-sdk.tar.gz', 'apiVersion': '26', 'sdkVersion': 'v26.0.0.105',
               'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
        with tempfile.TemporaryDirectory() as folder:
            pin_path = Path(folder) / 'pin.json'
            destination = Path(folder) / 'archive'
            sftp = MagicMock()
            sftp.lstat.side_effect = [
                Mock(st_mode=stat.S_IFDIR | 0o700), Mock(st_mode=stat.S_IFDIR | 0o700),
                Mock(st_mode=stat.S_IFREG | 0o600, st_size=len(data)),
            ] * 2
            ssh = MagicMock()
            ssh.__enter__.return_value = ssh
            ssh.open_sftp.return_value.__enter__.return_value = sftp
            with patch.dict(sys.modules, {'paramiko': Mock(SSHException=type('SSHException', (Exception,), {}))}), \
                    patch.object(release_ohos_toolchain, 'PIN_FILE', pin_path), \
                    patch.object(release_ohos_toolchain, 'connect_release_ssh', return_value=ssh) as connect:
                pin_path.write_text(json.dumps(pin | {'filename': '../' + pin['filename']}), encoding='utf-8')
                with self.assertRaisesRegex(ValueError, 'Invalid HarmonyOS CLI toolchain pin'):
                    release_ohos_toolchain.fetch_toolchain(destination, 'host', 'user')
                connect.assert_not_called()
                pin_path.write_text(json.dumps(pin), encoding='utf-8')
                source = sftp.open.return_value.__enter__.return_value
                source.read.side_effect = [b'X' + data[1:], b'', data, b'']
                with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
                    release_ohos_toolchain.fetch_toolchain(destination, 'host', 'user')
                self.assertFalse(destination.exists())
                release_ohos_toolchain.fetch_toolchain(destination, 'host', 'user')
                self.assertEqual(destination.read_bytes(), data)
                sftp.open.assert_called_with('/opt/bilimusic-ci-toolchains/ohos/' + pin['filename'], 'rb')

    def test_sftp_retries_from_the_last_written_offset(self):
        ssh = MagicMock()
        sftp = ssh.__enter__.return_value.open_sftp.return_value.__enter__.return_value
        first, second = MagicMock(), MagicMock()
        sftp.open.side_effect = [first, second]
        first.__enter__.return_value.read.side_effect = [b'c', TimeoutError()]
        second.__enter__.return_value.read.side_effect = [b'de']
        with tempfile.TemporaryDirectory() as folder, \
                patch.dict(sys.modules, {'paramiko': Mock(SSHException=type('SSHException', (Exception,), {}))}), \
                patch.object(release_ohos_toolchain, 'connect_release_ssh', return_value=ssh), \
                patch.object(release_ohos_toolchain.time, 'sleep'):
            target = Path(folder) / 'archive'
            target.write_bytes(b'ab...f')
            release_ohos_toolchain.fetch_part('host', 'user', Path('/protected/archive'), target, 2, 5, 6)
            self.assertEqual(target.read_bytes(), b'abcdef')
            second.__enter__.return_value.seek.assert_called_once_with(3)

    def test_verified_arm64_filename_can_be_packaged_without_rename(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            base = root / 'artifacts/ohos'
            base.mkdir(parents=True)
            name = ohos.hap_filename('0.5.1', 'aarch64')
            with zipfile.ZipFile(base / name, 'w') as hap:
                hap.writestr('module.json', json.dumps({'app': {
                    'bundleName': 'app.bilimusic.harmony', 'versionName': '0.5.1', 'versionCode': 50101,
                }}))
                hap.writestr('libs/arm64-v8a/libbilimusic_lib.so', b'\x7fELF' + bytes(14) + b'\xb7\x00')
                hap.writestr('ets/modules.abc', bytes(1001))
            notice = root / 'notice.json'
            notice.write_text('{}', encoding='utf-8')
            with patch.object(release_build, 'ROOT', root):
                release_build.package_target('ohos', '0.5.1', 2, 'a' * 40, root / 'patch', notice)
            fragment = json.loads((root / 'patch/build-info.json').read_text(encoding='utf-8'))['platforms'][0]
            self.assertEqual(fragment['file'], name)
            self.assertEqual((root / 'patch' / name).read_bytes(), (base / name).read_bytes())


class GiteeCloudTests(unittest.TestCase):
    def test_only_missing_commit_triggers_sync_and_requires_api_confirmation(self):
        source = 'a' * 40
        path = '/commits/' + source
        with tempfile.TemporaryDirectory() as folder:
            publisher = publish_release.Publisher(
                {'version': '0.5.2', 'source': source, 'revision': 'build1-all',
                 'repos': {'gitee': 'owner/repo'}}, {'gitee': 'test-token'}, folder)
            missing = publish_release.ApiError('gitee', 'GET', path, 404)
            with patch.object(publish_release, 'push_gitee_source') as push, patch.object(publish_release.time, 'sleep'):
                publisher.api = Mock(return_value={'sha': source})
                publisher.ensure_gitee_source(Path(folder))
                push.assert_not_called()
                publisher.api = Mock(side_effect=[missing, {'login': 'publisher'}, missing, {'sha': source}])
                publisher.ensure_gitee_source(Path(folder))
                push.assert_called_once_with('owner/repo', source, 'publisher', 'test-token', Path(folder))
                self.assertEqual(publisher.api.call_args.args, ('gitee', path))
                publisher.api = Mock(side_effect=publish_release.ApiError('gitee', 'GET', path, 403))
                with self.assertRaises(publish_release.ApiError):
                    publisher.ensure_gitee_source(Path(folder))
                self.assertEqual(push.call_count, 1)

    def test_git_sync_preserves_both_parents_and_refuses_unrelated_gitee_changes(self):
        def git(cwd, *args, env=None):
            return subprocess.check_output(
                ['git', '-c', 'user.name=Release Test', '-c', 'user.email=release@example.test', *args],
                cwd=cwd, text=True, stderr=subprocess.PIPE, env=env).strip()

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            git(root, 'init', '-b', 'main', 'source')
            checkout = root / 'source'
            (checkout / 'website').mkdir()
            (checkout / 'website/releases.json').write_text('{}', encoding='utf-8')
            git(checkout, 'add', '.')
            git(checkout, 'commit', '-m', 'base')
            remote = root / 'remote'
            git(root, 'clone', str(checkout), str(remote))
            git(remote, 'config', 'receive.denyCurrentBranch', 'updateInstead')
            (checkout / 'code').write_text('release source', encoding='utf-8')
            git(checkout, 'add', '.')
            git(checkout, 'commit', '-m', 'source')
            source = git(checkout, 'rev-parse', 'HEAD')
            config = root / 'gitconfig'
            config.write_text(f'[url "{remote.resolve().as_uri()}"]\n insteadOf = https://gitee.com/owner/repo.git\n', encoding='utf-8')
            with patch.dict(os.environ, {'GIT_CONFIG_GLOBAL': str(config)}):
                publish_release.push_gitee_source('owner/repo', source, 'publisher', 'test-token', checkout)
                self.assertEqual(git(remote, 'rev-parse', 'HEAD'), source)
                (remote / 'website/releases.json').write_text('{"build": 2}', encoding='utf-8')
                git(remote, 'commit', '-am', 'manifest')
                mirror = git(remote, 'rev-parse', 'HEAD')
                (checkout / 'website/releases.json').write_text('{"differentFormat": true}', encoding='utf-8')
                git(checkout, 'commit', '-am', 'source mirror edit')
                source = git(checkout, 'rev-parse', 'HEAD')
                publish_release.push_gitee_source('owner/repo', source, 'publisher', 'test-token', checkout)
                self.assertEqual(git(remote, 'rev-list', '--parents', '-n1', 'HEAD').split()[1:], [mirror, source])
                self.assertEqual((remote / 'website/releases.json').read_text(encoding='utf-8'), '{"build": 2}')
                (checkout / 'code').write_text('next source', encoding='utf-8')
                git(checkout, 'commit', '-am', 'next source')
                publish_release.push_gitee_source('owner/repo', git(checkout, 'rev-parse', 'HEAD'),
                                                 'publisher', 'test-token', checkout)
                (remote / 'other').write_text('remote code', encoding='utf-8')
                git(remote, 'add', '.')
                git(remote, 'commit', '-m', 'remote code')
                (checkout / 'code').write_text('another source', encoding='utf-8')
                git(checkout, 'commit', '-am', 'another source')
                with self.assertRaisesRegex(ValueError, 'outside the release manifests'):
                    publish_release.push_gitee_source('owner/repo', git(checkout, 'rev-parse', 'HEAD'),
                                                     'publisher', 'test-token', checkout)


class WebsiteCloudTests(unittest.TestCase):
    data = b'abcdefghijkl'
    url = 'https://bilimusic.cn/downloads/apk/build.apk'

    def response(self, status, data, headers):
        response = io.BytesIO(data)
        response.url, response.status, response.headers = self.url, status, headers
        return response

    def verify(self):
        package = {'id': 'android', 'status': 'available', 'file': 'build.apk',
                   'channels': [{'id': 'gitee'}], 'size': len(self.data),
                   'sha256': hashlib.sha256(self.data).hexdigest()}
        plan = {'siteHost': 'bilimusic.cn', 'changedPlatforms': ['android'], 'manifest': {'platforms': [package]}}
        return publish_release.verify_website_downloads(plan)

    def test_range_retries_one_part_and_rejects_tampering_and_wrong_offsets(self):
        for problem in (None, 'tampering', 'offset'):
            with self.subTest(problem=problem):
                attempts = {}

                def read(url, start, end):
                    attempts[start] = attempts.get(start, 0) + 1
                    data = self.data[start:end + 1]
                    if start == 4 and attempts[start] == 1:
                        data = data[:-1]
                    if start == 8 and problem == 'tampering':
                        data = b'xxxx'
                    first = start + (start == 8 and problem == 'offset')
                    return self.response(206, data, {'Content-Range': f'bytes {first}-{end}/12'})

                with patch.object(publish_release, 'website_response', side_effect=read), \
                        patch.object(publish_release, 'WEBSITE_RANGE_BYTES', 4), patch.object(publish_release.time, 'sleep'):
                    if problem:
                        with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch|Content-Range mismatch'):
                            self.verify()
                    else:
                        self.assertEqual(self.verify()[0]['verification'], 'full-download')
                        self.assertEqual(attempts, {0: 1, 4: 2, 8: 1})

    def test_initial_200_resumes_after_short_stream_with_range_or_restart(self):
        for status in (206, 200):
            with self.subTest(status=status):
                first = self.response(200, self.data[:5], {'Content-Length': '12'})
                retry = (self.response(206, self.data[5:], {'Content-Range': 'bytes 5-11/12'})
                         if status == 206 else self.response(200, self.data, {'Content-Length': '12'}))
                with patch.object(publish_release, 'website_response', side_effect=[first, retry]) as read, \
                        patch.object(publish_release, 'WEBSITE_RANGE_BYTES', 4), patch.object(publish_release.time, 'sleep'):
                    self.assertEqual(self.verify()[0]['size'], 12)
                    self.assertEqual(read.call_args.args, (self.url, 5, 11))
