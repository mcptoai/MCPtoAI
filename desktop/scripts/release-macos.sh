#!/bin/zsh
set -euo pipefail
cd "${0:A:h:h}"
IDENTITY="${MCPTOAI_DEVELOPER_ID:-}"
PROFILE="${MCPTOAI_NOTARY_PROFILE:-}"
# MCPTOAI_SKIP_NOTARIZE=1 yalnızca yerel test paketleri içindir (scripts/build-test-package.sh).
# Dağıtılan her paket notarize edilmelidir; varsayılan davranış değişmez.
SKIP_NOTARIZE="${MCPTOAI_SKIP_NOTARIZE:-0}"
if [[ -z "$IDENTITY" ]]; then
  print -u2 'Set MCPTOAI_DEVELOPER_ID before distribution.'; exit 2
fi
if [[ "$SKIP_NOTARIZE" != 1 && -z "$PROFILE" ]]; then
  print -u2 'Set MCPTOAI_NOTARY_PROFILE before distribution (MCPTOAI_SKIP_NOTARIZE=1 is for local test builds only).'; exit 2
fi
if [[ "$SKIP_NOTARIZE" == 1 ]]; then
  print -u2 'WARNING: MCPTOAI_SKIP_NOTARIZE=1 - local test build only, NOT for distribution.'
fi
security find-identity -v -p codesigning | grep -Fq "\"$IDENTITY\"" || { print -u2 'Developer ID identity unavailable.'; exit 2; }
DESKTOP_VERSION=$(node -p "require('./package.json').version")
AGENT_VERSION=$(../device-agent/.venv/bin/python -c "import tomllib; print(tomllib.load(open('../device-agent/pyproject.toml','rb'))['project']['version'])")
../device-agent/.venv/bin/python ../scripts/release_version.py --equivalent "$DESKTOP_VERSION" "$AGENT_VERSION" || { print -u2 "Version mismatch: Desktop $DESKTOP_VERSION != Agent $AGENT_VERSION"; exit 2; }
# Build native permission helper and Python agent.
npm run build:permission-helper:mac
npm run build:agent:mac
../device-agent/.venv/bin/python ../scripts/verify-release-versions.py --agent ../device-agent/dist/mcptoai-agent/mcptoai-agent --build-info build-info.json --release
# Sign the bundled Python executable before electron-builder signs the outer app.
AGENT="../device-agent/dist/mcptoai-agent/mcptoai-agent"
codesign --force --sign "$IDENTITY" --options runtime --timestamp "$AGENT"
codesign --verify --strict --verbose=2 "$AGENT"
HELPER="native/bin/permission-helper"
codesign --force --sign "$IDENTITY" --options runtime --timestamp "$HELPER"
codesign --verify --strict --verbose=2 "$HELPER"
# codesign changes executable bytes; regenerate the bundled integrity metadata afterwards.
node scripts/write-agent-version.js
# Build a real signed macOS app bundle for the background Device Agent.
# The LaunchAgent points to this bundle's native main executable, so macOS can
# attribute Background Activity to MCPtoAI instead of the certificate owner.
node scripts/build-device-agent-bundle-mac.js
AGENT_APP="build/device-agent/MCPtoAI Device Agent.app"
AGENT_LAUNCHER="$AGENT_APP/Contents/MacOS/mcptoai-device-agent"
codesign --force --sign "$IDENTITY" --options runtime --timestamp "$AGENT_LAUNCHER"
codesign --force --sign "$IDENTITY" --options runtime --timestamp "$AGENT_APP"
codesign --verify --deep --strict --verbose=2 "$AGENT_APP"
BUILDER_IDENTITY="${IDENTITY#Developer ID Application: }"
export CSC_NAME="$BUILDER_IDENTITY"
npx electron-builder --mac dir --config.mac.identity="$BUILDER_IDENTITY" --config.mac.hardenedRuntime=true
DMG="dist/MCPtoAI-$(node -p "require('./package.json').version")-arm64.dmg"
APP="dist/mac-arm64/MCPtoAI.app"
[[ -d "$APP" ]] || { print -u2 "Expected packaged app not found: $APP"; exit 3; }
BUNDLED_AGENT_APP="$APP/Contents/Library/LoginItems/MCPtoAI Device Agent.app"
BUNDLED_AGENT="$BUNDLED_AGENT_APP/Contents/Resources/agent/mcptoai-agent"
BUNDLED_HELPER="$BUNDLED_AGENT_APP/Contents/Resources/permission-helper"
# electron-builder has now produced the final signed app. Compute the integrity
# hash from that final tree, then write the metadata and re-sign ONLY the outer
# app with its required entitlements. This preserves all nested Electron seals.
node - "$BUNDLED_AGENT_APP/Contents/Resources/agent" "$APP/Contents/Resources/agent-version.json" <<'NODE'
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const [dir,out]=process.argv.slice(2);
function files(d){return fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(path.join(d,e.name)):e.isFile()?[path.join(d,e.name)]:[]).sort()}
const h=crypto.createHash('sha256'); for(const f of files(dir)){h.update(path.relative(dir,f));h.update('\0');h.update(fs.readFileSync(f));h.update('\0')}
const meta=JSON.parse(fs.readFileSync(out,'utf8')); meta.sha256=h.digest('hex'); fs.writeFileSync(out,JSON.stringify(meta,null,2)+'\n');
NODE
codesign --force --sign "$IDENTITY" --options runtime --timestamp --entitlements "build/entitlements.mac.plist" "$APP"
for TARGET in "$APP" "$APP/Contents/Frameworks/MCPtoAI Helper (Renderer).app"; do
  codesign -d --entitlements - "$TARGET" 2>/dev/null | grep -q 'com.apple.security.cs.allow-jit' || { print -u2 "Missing allow-jit entitlement: $TARGET"; exit 3; }
done
codesign --verify --strict --verbose=2 "$BUNDLED_AGENT"
codesign --verify --strict --verbose=2 "$BUNDLED_HELPER"
codesign --verify --deep --strict --verbose=2 "$BUNDLED_AGENT_APP"
codesign -dv --verbose=2 "$BUNDLED_AGENT" 2>&1 | grep -F "TeamIdentifier=WCUHC7RX92"
codesign --verify --deep --strict --verbose=2 "$APP"
node scripts/verify-agent-integrity.js "$BUNDLED_AGENT_APP/Contents/Resources/agent" "$APP/Contents/Resources/agent-version.json"
# Notarize and staple the final app BEFORE creating the DMG.
if [[ "$SKIP_NOTARIZE" != 1 ]]; then
  APP_ZIP="dist/MCPtoAI-${DESKTOP_VERSION}-arm64-app-notary.zip"
  ditto -c -k --keepParent "$APP" "$APP_ZIP"
  xcrun notarytool submit "$APP_ZIP" --keychain-profile "$PROFILE" --wait
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  spctl --assess --type execute --verbose=4 "$APP"
fi
# Build the DMG only after final metadata and final app signature are complete.
npx electron-builder --mac dmg --prepackaged "$APP" --config.mac.identity="$BUILDER_IDENTITY" --config.mac.hardenedRuntime=true
# Sign the DMG itself so Gatekeeper can assess the distribution container.
codesign --force --sign "$IDENTITY" --timestamp "$DMG"
if [[ "$SKIP_NOTARIZE" != 1 ]]; then
  xcrun notarytool submit "$DMG" --keychain-profile "$PROFILE" --wait
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  spctl --assess --type execute --verbose=4 "$APP"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"
fi
# Produce the updater ZIP only after the DMG has its final stapled ticket.
# electron-builder generates the matching ZIP blockmap from the final signed app.
npx electron-builder --mac zip --prepackaged "$APP" --config.mac.identity="$BUILDER_IDENTITY" --config.mac.hardenedRuntime=true
UPDATE_ZIP="dist/MCPtoAI-${DESKTOP_VERSION}-arm64.zip"
UPDATE_BLOCKMAP="${UPDATE_ZIP}.blockmap"
[[ -s "$UPDATE_ZIP" && -s "$UPDATE_BLOCKMAP" ]] || { print -u2 'Missing updater ZIP/blockmap'; exit 3; }
node scripts/verify-updater-release.js mac
# Verify the actual application inside the ZIP, not only the source app.
ZIP_CHECK_DIR=$(mktemp -d "${TMPDIR:-/tmp/}mcptoai-zip-verify.XXXXXXXX")
trap 'rm -rf "$ZIP_CHECK_DIR"' EXIT
ditto -x -k "$UPDATE_ZIP" "$ZIP_CHECK_DIR"
ZIP_APP="$ZIP_CHECK_DIR/MCPtoAI.app"
[[ -d "$ZIP_APP" ]] || { print -u2 'Updater ZIP contains no MCPtoAI.app'; exit 3; }
codesign --verify --deep --strict --verbose=2 "$ZIP_APP"
if [[ "$SKIP_NOTARIZE" != 1 ]]; then
  xcrun stapler validate "$ZIP_APP"
  spctl --assess --type execute --verbose=4 "$ZIP_APP"
fi
shasum -a 256 "$DMG" "$UPDATE_ZIP" "$UPDATE_BLOCKMAP"
if [[ "$SKIP_NOTARIZE" == 1 ]]; then
  print -u2 'NOT NOTARIZED - local test build only. Do not upload, publish or add to OTA.'
fi
