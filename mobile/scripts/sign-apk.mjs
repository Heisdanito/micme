// Signs an APK with MicMe's private release key, then checks the result.
//   node scripts/sign-apk.mjs <in.apk> <out.apk>
// The key lives in private/android/ (never in git). Lose it and existing users can't be updated.
// Set JAVA_HOME and ANDROID_HOME if they are not in the default Windows locations.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: node scripts/sign-apk.mjs <in.apk> <out.apk>');
if (resolve(input) === resolve(output)) throw new Error('Use a different file name for the signed APK.');

const keyDir = fileURLToPath(new URL('../../private/android/', import.meta.url));
const keystore = join(keyDir, 'upload-keystore.jks');
const properties = join(keyDir, 'keystore.properties');
for (const f of [input, keystore, properties]) if (!existsSync(f)) throw new Error(`Missing file: ${f}`);

const config = Object.fromEntries(
  readFileSync(properties, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)),
);

const exe = process.platform === 'win32' ? '.exe' : '';
const java = join(process.env.JAVA_HOME ?? 'C:/Program Files/Android/Android Studio/jbr', 'bin', `java${exe}`);
const tools = join(process.env.ANDROID_HOME ?? join(homedir(), 'AppData/Local/Android/Sdk'), 'build-tools');
const version = readdirSync(tools).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
const apksigner = (...args) =>
  execFileSync(java, ['-jar', join(tools, version, 'lib', 'apksigner.jar'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, MICME_KS_PASS: config.storePassword },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

apksigner('sign', '--ks', keystore, '--ks-key-alias', config.keyAlias, '--ks-pass', 'env:MICME_KS_PASS', '--out', output, input);
execFileSync(join(tools, version, `zipalign${exe}`), ['-c', '-P', '16', '4', output]);
const certs = apksigner('verify', '--print-certs', output);
if (/CN=Android Debug/.test(certs)) throw new Error('The APK still has the debug signature.');
console.log(certs.trim());
