#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
VERSION="1.1.1"
SDK="${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}"
BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-$SDK/build-tools/36.0.0}"
PLATFORM="${ANDROID_COMPILE_SDK:-$SDK/platforms/android-36}"
ANDROID_JAR="$PLATFORM/android.jar"
MANIFEST="$ROOT/app/src/main/AndroidManifest.xml"
RES="$ROOT/app/src/main/res"
JAVA="$ROOT/app/src/main/java/com/streamly/app/MainActivity.java"
OUT="$ROOT/out"
KEYSTORE="${KEYSTORE:-$ROOT/release.keystore}"
KEYSTORE_PASS="${KEYSTORE_PASS-streamly}"
KEY_ALIAS="${KEY_ALIAS-streamly}"
KEY_PASS="${KEY_PASS:-$KEYSTORE_PASS}"

if [[ ! -f "$ANDROID_JAR" ]]; then
  echo "Missing android.jar at $ANDROID_JAR" >&2
  exit 1
fi

for tool in aapt2 d8 zipalign apksigner; do
  if [[ ! -x "$BUILD_TOOLS/$tool" ]]; then
    echo "Missing $tool in $BUILD_TOOLS" >&2
    exit 1
  fi
done

rm -rf "$OUT"
mkdir -p "$OUT/classes" "$OUT/dex" "$OUT/apk" "$OUT/gen"

"$BUILD_TOOLS/aapt2" compile --dir "$RES" -o "$OUT/res.zip"
"$BUILD_TOOLS/aapt2" link -o "$OUT/apk/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$MANIFEST" \
  -R "$OUT/res.zip" \
  --auto-add-overlay \
  --min-sdk-version 26 \
  --target-sdk-version 36 \
  --java "$OUT/gen"

javac --release 8 -classpath "$ANDROID_JAR" -d "$OUT/classes" \
  "$JAVA" "$(find "$OUT/gen" -name 'R.java' -print -quit)"
mapfile -t CLASS_FILES < <(find "$OUT/classes" -name '*.class')
bash "$BUILD_TOOLS/d8" --lib "$ANDROID_JAR" --output "$OUT/dex" "${CLASS_FILES[@]}"
zip -j -q "$OUT/apk/base.apk" "$OUT/dex/classes.dex"
zipalign -f -p 4 "$OUT/apk/base.apk" "$OUT/apk/streamly-unsigned.apk"

if [[ ! -f "$KEYSTORE" ]]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" \
    -storepass "$KEYSTORE_PASS" -alias "$KEY_ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Streamly, O=Streamly, C=US" >/dev/null
  echo "Created $KEYSTORE with the default password. Back it up before shipping updates."
fi

bash "$BUILD_TOOLS/apksigner" sign \
  --ks "$KEYSTORE" \
  --ks-pass "pass:$KEYSTORE_PASS" \
  --key-pass "pass:$KEY_PASS" \
  --out "$OUT/apk/streamly-$VERSION.apk" \
  "$OUT/apk/streamly-unsigned.apk"

bash "$BUILD_TOOLS/apksigner" verify --print-certs "$OUT/apk/streamly-$VERSION.apk" >/dev/null
echo "Built $OUT/apk/streamly-$VERSION.apk"