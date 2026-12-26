// 构建安卓 APK：node build-apk.js（测试版，调试签名）/ node build-apk.js release（正式签名）
// 产物复制到项目上一级目录：掌盒-测试版.apk / 掌盒-v<版本号>.apk
// 需要 JDK 21 和安卓 SDK：用环境变量 JAVA_HOME、ANDROID_HOME 指定（Windows 上 ANDROID_HOME 默认取 Android Studio 的安装位置）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const env = {
  ...process.env,
  ANDROID_HOME: process.env.ANDROID_HOME || path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk'),
};

// Windows 上 JDK 内部要在临时目录建本地套接字，临时目录路径含中文时会报“Unable to establish loopback connection”，
// 遇到时用 PB_JVM_TMP 指定一个纯英文路径的临时目录
const jvmTmp = process.env.PB_JVM_TMP;
if (jvmTmp) {
  fs.mkdirSync(jvmTmp, { recursive: true });
  env.JAVA_TOOL_OPTIONS = `${env.JAVA_TOOL_OPTIONS || ''} -Djdk.net.unixdomain.tmpdir=${jvmTmp} -Djava.io.tmpdir=${jvmTmp}`.trim();
}

// 安卓构建工具不支持含中文的路径，用一个英文路径的目录联接指向本目录再构建
let appDir = path.resolve('.');
if (/[^\x00-\x7f]/.test(appDir) && process.platform === 'win32') {
  const link = process.env.PB_ASCII_DIR || path.join(path.parse(appDir).root, 'pocketbox-app-build');
  if (!fs.existsSync(link)) spawnSync('cmd', ['/c', 'mklink', '/J', link, appDir], { stdio: 'inherit' });
  if (fs.realpathSync(link) !== fs.realpathSync(appDir)) { console.error(`${link} 指向了别的目录，换一个：设置 PB_ASCII_DIR`); process.exit(1); }
  appDir = link;
}
const androidDir = path.join(appDir, 'android');
// Gradle 从 local.properties 找安卓 SDK；路径里的反斜杠要转义
fs.writeFileSync(path.join(androidDir, 'local.properties'), `sdk.dir=${env.ANDROID_HOME.replace(/\\/g, '\\\\')}\n`);

const gradlew = path.join(androidDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
const release = process.argv[2] === 'release';
if (release && !fs.existsSync(path.join(appDir, 'release-signing', 'keystore.properties'))) {
  console.error('找不到 release-signing/keystore.properties，无法正式签名');
  process.exit(1);
}
const r = spawnSync(gradlew, [`assemble${release ? 'Release' : 'Debug'}`, '--no-daemon'], { cwd: androidDir, env, stdio: 'inherit', shell: process.platform === 'win32' });
if (r.status !== 0) process.exit(r.status || 1);

const gradleText = fs.readFileSync(path.join(androidDir, 'app', 'build.gradle'), 'utf8');
const version = gradleText.match(/versionName "([^"]+)"/)[1];
const apk = release
  ? path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')
  : path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const dest = path.resolve('..', release ? `掌盒-v${version}.apk` : '掌盒-测试版.apk');
fs.copyFileSync(apk, dest);
console.log(`APK 已生成：${dest}（${(fs.statSync(dest).size / 1048576).toFixed(1)} MB）`);
