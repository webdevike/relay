// electron-builder afterPack for Relay Fresh (package-onboarding.sh RELAY_VARIANT=fresh): `protocols`
// arrays merge with the base config's relay:// entry, so this swaps the URL types for relay-fresh://
// only, before signing. relay:// stays the standard Relay's.
const { execFileSync } = require('node:child_process')
const path = require('node:path')

exports.default = async function afterPack(context) {
  const plist = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
    'Contents/Info.plist',
  )
  const types = '[{"CFBundleURLName":"Relay Fresh","CFBundleURLSchemes":["relay-fresh"]}]'
  execFileSync('plutil', ['-replace', 'CFBundleURLTypes', '-json', types, plist])
}
