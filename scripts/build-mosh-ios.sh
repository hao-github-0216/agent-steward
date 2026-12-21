#!/bin/sh
set -eu

MOSH_VERSION=1.4.0
MOSH_URL=https://github.com/mobile-shell/mosh/releases/download/mosh-1.4.0/mosh-1.4.0.tar.gz
MOSH_SHA256=872e4b134e5df29c8933dff12350785054d2fd2839b5ae6b5587b14db1465ddd
MOSH_SIZE=393465
MOSH_CHECKSUM_SOURCE='Debian official mosh_1.4.0-1.dsc orig tarball'
PROTOBUF_VERSION=21.12
PROTOBUF_URL=https://github.com/protocolbuffers/protobuf/releases/download/v21.12/protobuf-all-21.12.tar.gz
PROTOBUF_SHA256=2c6a36c7b5a55accae063667ef3c55f2642e67476d96d355ff0acb13dbb47f09
PROTOBUF_SIZE=7649074
PROTOBUF_CHECKSUM_SOURCE='Homebrew official protobuf@21 formula'
IOS_DEPLOYMENT_TARGET=17.0

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
SUPPORT="$ROOT/scripts/mosh-ios"
WORK="$ROOT/ios-native/.mosh-build"
OUT="$ROOT/ios-native/Vendor/Mosh.xcframework"

usage() {
    printf 'Usage: sh scripts/build-mosh-ios.sh\n\n'
    printf 'Build mosh 1.4.0 and protobuf-lite 21.12 for iOS 17.0, arm64 device and simulator.\n'
    printf 'Requires macOS, Xcode, make, curl, patch, and Python 3. Installs no packages.\n'
    printf 'Downloads are cached and verified on every run. Build directories are replaced.\n'
    printf 'The complete build has a 40-minute deadline. JOBS defaults to 6.\n\n'
    printf 'Example: sh scripts/build-mosh-ios.sh > /tmp/mosh-build.log 2>&1\n'
}

fail() {
    printf 'ERROR: %s\n' "$*" >&2
    exit 1
}

if [ "$#" -eq 1 ] && [ "$1" = --help ]; then
    usage
    exit 0
fi
[ "$#" -eq 0 ] || { usage >&2; exit 2; }
[ "$(uname -s)" = Darwin ] || fail 'Run this script on macOS with Xcode.'
for tool in python3 curl shasum tar make patch xcrun xcodebuild awk stat; do
    command -v "$tool" >/dev/null 2>&1 || fail "Missing tool: $tool; no packages were installed."
done
if [ "${MOSH_BUILD_DEADLINE_ACTIVE:-}" != 1 ]; then
    exec python3 "$SUPPORT/with-timeout.py" 2400 env MOSH_BUILD_DEADLINE_ACTIVE=1 sh "$0"
fi

JOBS=${JOBS:-6}
case "$JOBS" in ''|*[!0-9]*|0) fail 'JOBS must be a positive integer.' ;; esac
unset CFLAGS CXXFLAGS CPPFLAGS LDFLAGS CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH LIBRARY_PATH
unset MACOSX_DEPLOYMENT_TARGET IPHONEOS_DEPLOYMENT_TARGET

DOWNLOADS="$WORK/downloads"
SRC="$WORK/src"
BUILD="$WORK/build"
GEN="$BUILD/protobufs"
mkdir -p "$DOWNLOADS" "$(dirname "$OUT")"

fetch() {
    name=$1
    url=$2
    expected=$3
    size=$4
    archive="$DOWNLOADS/$name"
    if [ ! -f "$archive" ]; then
        printf '\n=== Download %s\n' "$name"
        curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fLSs \
            --connect-timeout 30 --max-time 300 "$url" -o "$archive.part"
        mv "$archive.part" "$archive"
    fi
    actual=$(shasum -a 256 "$archive" | awk '{print $1}')
    [ "$actual" = "$expected" ] || fail "SHA-256 mismatch for $name: expected $expected, got $actual"
    [ "$(stat -f %z "$archive")" = "$size" ] || fail "Size mismatch for $name"
    printf 'SHA-256 OK: %s  %s (%s bytes)\n' "$actual" "$name" "$size"
}

fetch "mosh-$MOSH_VERSION.tar.gz" "$MOSH_URL" "$MOSH_SHA256" "$MOSH_SIZE"
fetch "protobuf-all-$PROTOBUF_VERSION.tar.gz" "$PROTOBUF_URL" "$PROTOBUF_SHA256" "$PROTOBUF_SIZE"
printf 'Checksum sources: %s; %s\n' "$MOSH_CHECKSUM_SOURCE" "$PROTOBUF_CHECKSUM_SOURCE"

rm -rf "$SRC" "$BUILD"
mkdir -p "$SRC/mosh" "$SRC/protobuf" "$BUILD/host" "$GEN" "$BUILD/headers"
tar -xzf "$DOWNLOADS/mosh-$MOSH_VERSION.tar.gz" -C "$SRC/mosh" --strip-components=1
tar -xzf "$DOWNLOADS/protobuf-all-$PROTOBUF_VERSION.tar.gz" -C "$SRC/protobuf" --strip-components=1
for file in "$SUPPORT"/*.patch; do
    patch --batch --fuzz=0 -p1 -d "$SRC/mosh" < "$file"
done
cp "$SUPPORT/MoshClient.h" "$SUPPORT/module.modulemap" "$BUILD/headers/"

CLANG=$(xcrun --sdk macosx --find clang)
CLANGXX=$(xcrun --sdk macosx --find clang++)
AR=$(xcrun --find ar)
RANLIB=$(xcrun --find ranlib)
BUILD_HOST=$("$SRC/protobuf/config.guess")
MAC_SDK=$(xcrun --sdk macosx --show-sdk-path)

printf '\n=== Build host protoc 3.21.12\n'
(
    cd "$BUILD/host"
    CC="$CLANG" CXX="$CLANGXX" AR="$AR" RANLIB="$RANLIB" \
        CFLAGS="-Os -isysroot $MAC_SDK" \
        CXXFLAGS="-Os -DNDEBUG -std=c++17 -isysroot $MAC_SDK" \
        LDFLAGS="-isysroot $MAC_SDK" \
        "$SRC/protobuf/configure" --disable-shared --enable-static \
            --without-zlib --disable-maintainer-mode --disable-dependency-tracking --no-recursion
    make -C src -j"$JOBS" protoc
)
PROTOC="$BUILD/host/src/protoc"
"$PROTOC" --version
for proto in userinput hostinput transportinstruction; do
    "$PROTOC" --proto_path="$SRC/mosh/src/protobufs" --cpp_out="$GEN" \
        "$SRC/mosh/src/protobufs/$proto.proto"
done

build_slice() {
    sdk=$1
    target=$2
    slice=$3
    sdk_path=$(xcrun --sdk "$sdk" --show-sdk-path)
    cxx=$(xcrun --sdk "$sdk" --find clang++)
    cc=$(xcrun --sdk "$sdk" --find clang)
    flags="-target $target -isysroot $sdk_path"
    pb="$BUILD/$slice/protobuf"
    objects="$BUILD/$slice/mosh"
    mkdir -p "$pb" "$objects"

    printf '\n=== Build protobuf-lite: %s\n' "$slice"
    (
        cd "$pb"
        CC="$cc" CXX="$cxx" AR="$AR" RANLIB="$RANLIB" \
            CFLAGS="$flags -Os -fPIC" \
            CXXFLAGS="$flags -Os -DNDEBUG -std=c++17 -fPIC" \
            LDFLAGS="$flags" \
            "$SRC/protobuf/configure" --build="$BUILD_HOST" --host=arm-apple-darwin \
                --disable-shared --enable-static --without-zlib \
                --disable-maintainer-mode --disable-dependency-tracking --no-recursion \
                --with-protoc="$PROTOC"
        make -C src -j"$JOBS" libprotobuf-lite.la
    )
    printf '\n=== Build mosh client with minimal config.h and CommonCrypto: %s\n' "$slice"
    make -f "$SUPPORT/Makefile" -j"$JOBS" \
        MOSH_SRC="$SRC/mosh" SUPPORT="$SUPPORT" \
        PROTO_INCLUDE="$SRC/protobuf/src" PROTO_GEN="$GEN" \
        OBJ_DIR="$objects" CXX="$cxx" AR="$AR" TARGET_FLAGS="$flags"
    xcrun libtool -static -o "$BUILD/$slice/libMosh.a" \
        "$objects/libmosh-client.a" "$pb/src/.libs/libprotobuf-lite.a"
    xcrun lipo -verify_arch arm64 "$BUILD/$slice/libMosh.a"
}

build_slice iphoneos "arm64-apple-ios$IOS_DEPLOYMENT_TARGET" ios-arm64
build_slice iphonesimulator "arm64-apple-ios$IOS_DEPLOYMENT_TARGET-simulator" ios-arm64-simulator

printf '\n=== Create Mosh.xcframework\n'
rm -rf "$OUT"
xcodebuild -create-xcframework \
    -library "$BUILD/ios-arm64/libMosh.a" -headers "$BUILD/headers" \
    -library "$BUILD/ios-arm64-simulator/libMosh.a" -headers "$BUILD/headers" \
    -output "$OUT"
mkdir -p "$OUT/LICENSES"
cp "$SRC/mosh/COPYING" "$OUT/LICENSES/mosh-GPL-3.0.txt"
cp "$SRC/mosh/COPYING.iOS" "$OUT/LICENSES/mosh-COPYING.iOS.txt"
cp "$SRC/protobuf/LICENSE" "$OUT/LICENSES/protobuf-BSD-3-Clause.txt"

python3 - "$OUT" <<'PY'
import plistlib
import sys
from pathlib import Path
root = Path(sys.argv[1])
with (root / "Info.plist").open("rb") as file:
    libraries = plistlib.load(file)["AvailableLibraries"]
assert {lib["LibraryIdentifier"] for lib in libraries} == {"ios-arm64", "ios-arm64-simulator"}
for lib in libraries:
    assert lib["SupportedPlatform"] == "ios"
    assert lib["SupportedArchitectures"] == ["arm64"]
    assert (root / lib["LibraryIdentifier"] / lib["LibraryPath"]).is_file()
    assert (root / lib["LibraryIdentifier"] / lib["HeadersPath"] / "MoshClient.h").is_file()
    if lib["LibraryIdentifier"].endswith("simulator"):
        assert lib["SupportedPlatformVariant"] == "simulator"
    print("PASS: " + lib["LibraryIdentifier"] + " (arm64)")
PY
printf 'BUILD SUCCEEDED: %s\n' "$OUT"
