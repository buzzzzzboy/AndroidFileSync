#!/bin/bash

# Build an AndroidFileSync DMG for personal use with only the Command Line Tools:
# no Xcode, no Apple certificate. The app is ad-hoc signed and built for this Mac's
# architecture, so use build-dmg.sh for anything you give to other people.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

APP_NAME="AndroidFileSync"
BUILD_DIR="$PWD/build"
PBXPROJ="$APP_NAME.xcodeproj/project.pbxproj"

setting() {
    sed -nE "s/^[[:space:]]*$1 = \"?([^\";]+)\"?;/\1/p" "$PBXPROJ" | sort -u | tail -1
}
VERSION=$(setting MARKETING_VERSION)
BUILD_NUMBER=$(setting CURRENT_PROJECT_VERSION)
BUNDLE_ID=$(setting PRODUCT_BUNDLE_IDENTIFIER)
MIN_MACOS=$(setting MACOSX_DEPLOYMENT_TARGET)
ARCH=$(uname -m)
SDK=$(xcrun --sdk macosx --show-sdk-path)

WORK=$(mktemp -d "${TMPDIR:-/tmp}/afs-local.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$BUILD_DIR" "$WORK/obj" "$WORK/dmg" "$WORK/AppIcon.iconset"

echo "🔨 Compiling $APP_NAME $VERSION ($BUILD_NUMBER) for $ARCH..."
cp -R "$APP_NAME" "$WORK/src"
# The #Preview macro plugin ships only with Xcode; drop previews from the copy.
python3 -I - "$WORK/src" <<'PY'
import pathlib, re, sys
for path in pathlib.Path(sys.argv[1]).rglob('*.swift'):
    text = original = path.read_text()
    while (match := re.search(r'^#Preview[^\n]*\{', text, re.M)):
        end, depth = match.end(), 1
        while depth:
            depth += {'{': 1, '}': -1}.get(text[end], 0)
            end += 1
        text = text[:match.start()] + '\n' * text[match.start():end].count('\n') + text[end:]
    if text != original:
        path.write_text(text)
PY

find "$WORK/src" -name '*.swift' | sed 's/.*/"&"/' > "$WORK/sources.txt"
FEATURES=()
for feature in MemberImportVisibility NonisolatedNonsendingByDefault InferIsolatedConformances \
    InferSendableFromCaptures GlobalActorIsolatedTypesUsability DisableOutwardActorInference; do
    FEATURES+=(-enable-upcoming-feature "$feature")
done
if ! (cd "$WORK/obj" && swiftc -c -O -whole-module-optimization -num-threads "$(sysctl -n hw.ncpu)" \
    -module-name "$APP_NAME" -parse-as-library -swift-version 5 -default-isolation MainActor \
    "${FEATURES[@]}" -target "$ARCH-apple-macosx$MIN_MACOS" -sdk "$SDK" \
    -import-objc-header "$WORK/src/$APP_NAME-Bridging-Header.h" \
    @"$WORK/sources.txt") > "$BUILD_DIR/build-local.log" 2>&1; then
    grep -E 'error:' "$BUILD_DIR/build-local.log" | sort -u >&2 || true
    echo "❌ Compile failed. Full log: $BUILD_DIR/build-local.log" >&2
    exit 1
fi

echo "📦 Assembling app..."
APP="$WORK/dmg/$APP_NAME.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
swiftc -target "$ARCH-apple-macosx$MIN_MACOS" -sdk "$SDK" "$WORK"/obj/*.o -o "$APP/Contents/MacOS/$APP_NAME"
strip -x "$APP/Contents/MacOS/$APP_NAME"
cp "$APP_NAME/Resources/adb" "$APP/Contents/Resources/adb"
chmod +x "$APP/Contents/Resources/adb"
cp "$APP_NAME"/Assets.xcassets/AppIcon.appiconset/icon_*.png "$WORK/AppIcon.iconset/"
iconutil -c icns "$WORK/AppIcon.iconset" -o "$APP/Contents/Resources/AppIcon.icns"

PLIST="$APP/Contents/Info.plist"
cp Info.plist "$PLIST"
plist() { plutil -replace "$1" "-$2" "$3" "$PLIST"; }
plist CFBundleDevelopmentRegion string en
plist CFBundleExecutable string "$APP_NAME"
plist CFBundleIconFile string AppIcon
plist CFBundleIdentifier string "$BUNDLE_ID"
plist CFBundleInfoDictionaryVersion string 6.0
plist CFBundleName string "$APP_NAME"
plist CFBundlePackageType string APPL
plist CFBundleShortVersionString string "$VERSION"
plist CFBundleVersion string "$BUILD_NUMBER"
plist LSMinimumSystemVersion string "$MIN_MACOS"
plist NSPrincipalClass string NSApplication
plist NSHighResolutionCapable bool YES

echo "🔏 Signing (ad hoc)..."
xattr -cr "$APP"
codesign --force --sign - --identifier "$BUNDLE_ID.adb" "$APP/Contents/Resources/adb"
codesign --force --sign - "$APP"
codesign --verify --deep --strict "$APP"

echo "💿 Creating DMG..."
ln -s /Applications "$WORK/dmg/Applications"
DMG="$BUILD_DIR/$APP_NAME-$VERSION-local.dmg"
hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$WORK/dmg" -ov -format UDZO "$DMG"
echo "✅ $DMG"
