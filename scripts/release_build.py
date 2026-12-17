"""Build and collect the native installers used by the patch publisher."""
import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from release_changelog import ROOT
from release_packages import ANDROID_CERTIFICATE, ANDROID_LARGE_IDS, android_abis, digest, require, validate_ios_acl, verify_native
from publish_release import save_json

# The keys match the download manifest. A Linux build produces both package formats.
TARGETS = {
    'android': ('Android', 'arm64', 'aarch64-linux-android', {'android': 'Android_arm64.apk'}),
    'android-large': ('Android Large Screen', 'universal', 'aarch64-linux-android,armv7-linux-androideabi',
                      {'android-large': 'Android_LargeScreen_universal.apk'}),
    'mac': ('macOS', 'arm64', 'aarch64-apple-darwin', {'mac': 'macOS_arm64.dmg'}),
    'mac-intel': ('macOS', 'x64', 'x86_64-apple-darwin', {'mac-intel': 'macOS_x64.dmg'}),
    'windows': ('Windows', 'x64', 'x86_64-pc-windows-msvc', {'windows': 'Windows_x64_setup.exe'}),
    'windows-arm64': ('Windows', 'arm64', 'aarch64-pc-windows-msvc', {'windows-arm64': 'Windows_arm64_setup.exe'}),
    'linux-x64': ('Linux', 'x64', 'x86_64-unknown-linux-gnu', {
        'linux-x64-appimage': 'Linux_x64.AppImage', 'linux-x64-deb': 'Linux_x64.deb'}),
    'ios': ('iOS', 'arm64', 'aarch64-apple-ios', {'ios': 'iOS_arm64-unsigned.ipa'}),
    'ohos': ('HarmonyOS NEXT', 'arm64', 'aarch64-unknown-linux-ohos', {'ohos': 'HarmonyOS_NEXT_arm64-unsigned.hap'}),
}
ANDROID = tuple(key for key in TARGETS if key.startswith('android'))
DESKTOP = ('windows', 'windows-arm64', 'linux-x64', 'mac', 'mac-intel')


def target_package_ids(target):
    return ANDROID_LARGE_IDS if target == 'android-large' else tuple(TARGETS[target][3])


def run(*args, env=None):
    if sys.platform == 'win32' and args[0] == 'pnpm':
        args = ('cmd.exe', '/d', '/c', 'pnpm.cmd', *args[1:])
    subprocess.run(args, cwd=ROOT, env=env, check=True)


def one_file(directory, pattern):
    files = list(directory.glob(pattern))
    require(len(files) == 1 and files[0].is_file(), f'Expected one build output matching {pattern}')
    return files[0]


def android_sdk():
    return Path(os.getenv('ANDROID_HOME') or os.getenv('ANDROID_SDK_ROOT') or Path.home() / 'Library/Android/sdk')


def apksigner():
    name = 'apksigner.bat' if sys.platform == 'win32' else 'apksigner'
    path = android_sdk() / 'build-tools/36.0.0' / name
    require(path.is_file(), 'Android Build Tools 36.0.0 are required to verify APK signatures')
    return str(path)


def checked_android_signature(path):
    output = subprocess.check_output([apksigner(), 'verify', '--verbose', '--print-certs', path], stderr=subprocess.DEVNULL, text=True)
    fingerprints = [line.split(': ', 1)[1] for line in output.splitlines() if 'certificate SHA-256 digest: ' in line]
    require(fingerprints == [ANDROID_CERTIFICATE], 'APK signer differs from the production certificate')


def verify_android_strip(archive):
    ndk = Path(os.getenv('NDK_HOME') or android_sdk() / 'ndk/27.2.12479018')
    readelf = one_file(ndk / 'toolchains/llvm/prebuilt', '*/bin/llvm-readelf' + ('.exe' if sys.platform == 'win32' else ''))
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(temporary) / 'library.so'
        for name in archive.namelist():
            if name.startswith('lib/') and name.endswith('.so'):
                path.write_bytes(archive.read(name))
                sections = subprocess.check_output([readelf, '--sections', path], stderr=subprocess.DEVNULL, text=True)
                require('.symtab' not in sections and '.debug_' not in sections, 'Unstripped Android library: ' + name)


def local_plugin_roots():
    names = ('BILIMUSIC_PLUGIN_PUBLIC_KEY', 'BILIMUSIC_PLUGIN_RECOVERY_PUBLIC_KEY',
             'BILIMUSIC_PLUGIN_DESKTOP_PUBLIC_KEY', 'BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY')
    if os.getenv(names[-1]):
        return
    try:
        output = subprocess.check_output(['gh', 'variable', 'list', '--repo', 'licpp/BiliMusic-Desktop', '--json', 'name,value'],
                                         stderr=subprocess.DEVNULL, timeout=20)
    except (OSError, subprocess.SubprocessError):
        raise ValueError('Set the production plugin recovery public key or sign in with gh to read repository public variables') from None
    for row in json.loads(output):
        if row['name'] in names and not os.getenv(row['name']):
            os.environ[row['name']] = row['value']


def sign_android(source, destination):
    directory = Path.home() / '.config/BiliMusic/signing'
    key, cert = os.getenv('BILIMUSIC_ANDROID_RELEASE_KEY_DER'), os.getenv('BILIMUSIC_ANDROID_RELEASE_CERT_PEM')
    require(bool(key) == bool(cert), 'Set both BILIMUSIC_ANDROID_RELEASE signing inputs')
    with tempfile.TemporaryDirectory() as temp:
        private, certificate = Path(temp) / 'release.der', Path(temp) / 'release.pem'
        try:
            private.write_bytes(base64.b64decode(key, validate=True) if key else (directory / 'android-preview-key.der').read_bytes())
            certificate.write_bytes(cert.encode() if cert else (directory / 'android-preview-cert.pem').read_bytes())
            der = subprocess.check_output(['openssl', 'x509', '-in', certificate, '-outform', 'DER'], stderr=subprocess.DEVNULL)
            require(hashlib.sha256(der).hexdigest() == ANDROID_CERTIFICATE, 'Android release certificate differs from production')
            subprocess.run([apksigner(), 'sign', '--key', private, '--cert', certificate, '--out', destination, source],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            checked_android_signature(destination)
        except (OSError, ValueError, subprocess.CalledProcessError):
            raise ValueError('Android release signing failed. Check signing inputs and the production certificate.') from None


def build_target(target, version, build):
    env = dict(os.environ, BILIMUSIC_BUILD_NUMBER=str(build), BILIMUSIC_REQUIRE_PLUGIN_V4='1')
    platform, _, rust, _ = TARGETS[target]
    cargo = Path(env.get('CARGO_TARGET_DIR', ROOT / 'src-tauri/target'))
    if target == 'android':
        run('pnpm', 'run', 'android:local', 'build', env=env)
    elif target == 'android-large':
        run('pnpm', 'run', 'android:large-screen', '--ci', env=env)
    elif target == 'ios':
        run('pnpm', 'run', 'ios:build', env=env)
    elif target == 'ohos':
        run(sys.executable, 'scripts/ohos.py', 'build', '--target', 'aarch64', env=env)
    elif platform == 'Linux':
        run('pnpm', 'run', 'tauri', 'build', '--ci', '--target', rust, '--bundles', 'appimage,deb', env=env)
        deb = one_file(cargo / rust / 'release/bundle/deb', '*.deb')
        run('bash', 'scripts/stamp-debian-version.sh', str(deb), version, env=env)
    else:
        run('pnpm', 'run', 'build:updater', '--ci', '--target', rust, env=env)


def native_output(target, version, suffix):
    platform, arch, rust, _ = TARGETS[target]
    if target == 'android':
        return one_file(ROOT / 'src-tauri/gen/android/app/build/outputs/apk/universal/release', '*.apk')
    if target in ANDROID:
        return ROOT / f'artifacts/BiliMusic-{version}-Android-LargeScreen/BiliMusic_{version}_Android_LargeScreen_{arch}-unsigned.apk'
    if target == 'ios':
        return ROOT / 'src-tauri/target/ios-unsigned' / f'BiliMusic_{version}_{suffix}'
    if target == 'ohos':
        return ROOT / 'artifacts/ohos' / f'BiliMusic_{version}_{suffix}'
    directory = Path(os.getenv('CARGO_TARGET_DIR', ROOT / 'src-tauri/target')) / rust / 'release/bundle'
    kind = {'.dmg': 'dmg', '.exe': 'nsis', '.deb': 'deb', '.AppImage': 'appimage'}[Path(suffix).suffix]
    return one_file(directory / kind, '*' + Path(suffix).suffix)


def package_target(target, version, build, source, output, notice=None):
    platform, architecture, rust, packages = TARGETS[target]
    output.mkdir(parents=True, exist_ok=False)
    if notice is None:
        notice = output / 'licenses.json'
        manifest = 'artifacts/ohos/workspace/src-tauri/Cargo.toml' if target == 'ohos' else 'src-tauri/Cargo.toml'
        run('node', 'scripts/release-notices.mjs', rust, str(notice), manifest)
    fragments = []
    for key, suffix in packages.items():
        original = native_output(target, version, suffix)
        name = f'BiliMusic_{version}_{suffix}'
        destination = output / name
        if target in ANDROID:
            sign_android(original, destination)
            with zipfile.ZipFile(destination) as archive:
                verify_android_strip(archive)
                dex = b''.join(archive.read(file) for file in archive.namelist() if file.endswith('.dex'))
                for method in ('setWebView', 'getCookies', 'clearAllBrowsingData', 'loadUrlMainThread', 'loadHTMLMainThread', 'evalScript'):
                    require(method.encode() + b'\0' in dex, 'Missing Android JNI method: ' + method)
                recovery = os.getenv('BILIMUSIC_PLUGIN_DESKTOP_RECOVERY_PUBLIC_KEY')
                require(recovery and len(base64.b64decode(recovery, validate=True)) == 32, 'Missing production plugin recovery key')
                for abi in android_abis(architecture):
                    require(recovery.encode() in archive.read(f'lib/{abi}/libbilimusic_lib.so'),
                            'Production plugin recovery key missing from APK: ' + abi)
        else:
            shutil.copy2(original, destination)
        verify_native(destination, platform, version, ANDROID_CERTIFICATE, architecture, build)
        if platform == 'Windows':
            shutil.copy2(str(original) + '.sig', str(destination) + '.sig')
        if platform == 'macOS':
            archive = one_file(original.parent.parent / 'macos', '*.app.tar.gz')
            ota = destination.with_suffix('.app.tar.gz')
            shutil.copy2(archive, ota)
            shutil.copy2(str(archive) + '.sig', str(ota) + '.sig')
        shutil.copy2(notice, output / f'THIRD_PARTY_LICENSES-{key}.json')
        fragments.append(dict(platform=platform, architecture=architecture, version=version, source=source,
                              build=build, file=name, bytes=destination.stat().st_size, sha256=digest(destination)))
        print(f'Verified {key} {version}.{build}' + (f' · Android certificate {ANDROID_CERTIFICATE}' if target in ANDROID else ''), flush=True)
    if target == 'ios':
        acl = output / 'ios-bridge-acl.json'
        run('node', 'scripts/ios-verify-acl.mjs', str(acl))
        validate_ios_acl(acl, fragments[0])
    if notice == output / 'licenses.json':
        notice.unlink()
    save_json(output / 'build-info.json', {'version': version, 'source': source, 'target': target, 'platforms': fragments,
                                         'validation': {'androidCertificateSha256': ANDROID_CERTIFICATE}})
