// CI-only: isolate installed preview apps from stable YardShift.
// GitHub Actions checks out a disposable tree; do not run in a stable checkout.
import fs from 'node:fs';

if (process.env.GITHUB_ACTIONS !== 'true' || !process.env.GITHUB_ENV) {
  throw new Error('Pilot configuration is for disposable GitHub CI workspaces only');
}
fs.appendFileSync(process.env.GITHUB_ENV, 'YARDSHIFT_TEAM_PILOT=1\n');
if (process.argv[2] === 'desktop') {
  const path = 'src-tauri/tauri.conf.json';
  const config = JSON.parse(fs.readFileSync(path, 'utf8'));
  config.identifier += '.pilot';
  config.productName += ' Pilot';
  config.app.windows[0].title += ' Pilot';
  fs.writeFileSync(path, JSON.stringify(config, null, 2));
} else if (process.argv[2] === 'android') {
  const path = 'src-tauri/gen/android/app/build.gradle.kts';
  const config = fs.readFileSync(path, 'utf8');
  const debug = 'getByName("debug") {';
  if (!config.includes(debug)) throw new Error('Missing Android debug build type');
  fs.writeFileSync(path, config.replace(debug, debug + '\n            applicationIdSuffix = ".pilot"'));
  const strings = 'src-tauri/gen/android/app/src/main/res/values/strings.xml';
  fs.writeFileSync(strings, fs.readFileSync(strings, 'utf8').replaceAll('"YardShift"', '"YardShift Pilot"'));
} else {
  throw new Error('Expected desktop or android');
}
