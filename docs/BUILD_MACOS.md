# Build Wangle.AI Media on macOS

Install Xcode command-line tools, Node.js 24 and a stable Rust toolchain on a Mac. Run the following commands at the repository root.

```sh
npm ci --prefix app
npm ci --prefix extension
npm run build --prefix extension
```

For Apple Silicon, run the following.

```sh
rustup target add aarch64-apple-darwin
node scripts/build-sidecar.mjs --target aarch64-apple-darwin
cd app
npm exec -- tauri build --target aarch64-apple-darwin --bundles dmg
```

For Intel, replace `aarch64-apple-darwin` with `x86_64-apple-darwin` in all three commands. Use `target/<architecture>/release/bundle/dmg` to find the result. The Windows host cannot run the Apple tools needed to create a DMG.

The default configuration uses ad-hoc signing. Configure Apple Developer ID signing and notarization for public distribution. A build workflow runs both architectures on macOS runners.

The app bundle includes the Wangle Media native host and the browser extension files. To find the extension after installation, open **Settings → Browser integration**.
