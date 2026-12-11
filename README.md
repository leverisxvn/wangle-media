# Wangle.AI Media

Desktop workspace for batch downloads, browser video capture, and short-form video production. Reup Studio offers source playback, crop and trim controls, Facebook Reels and YouTube Shorts previews, editable Hook and CTA banners, and a persistent export queue.

## Build the installers

Use Node.js 24 and a recent stable Rust toolchain. Install the native build tools for your operating system, then run these commands from the repository root.

```sh
npm ci --prefix app
npm ci --prefix extension
npm run build --prefix extension
node scripts/build-sidecar.mjs
```

- On Windows, run `npm exec -- tauri build --bundles nsis,msi` from the `app` directory. The installers are under `target/release/bundle`.
- On macOS, run `npm exec -- tauri build --bundles dmg` from the `app` directory. See [macOS build instructions](docs/BUILD_MACOS.md) for the architecture-specific commands.

The [installer workflow](.github/workflows/release.yml) builds Windows x64 and macOS installers for Apple Silicon and Intel and attaches them to the workflow run.

## Browser integration

Open **Settings → Browser integration** for the bundled Chromium and Firefox extension directories and the installation steps. The desktop and extension exchange downloads over the Wangle Media native messaging host.

## Licensing

The application is distributed with the [MIT license and upstream copyright notice](LICENSE). The startup signature is adapted from [Wangle.AI’s splash reference](https://github.com/leverisxvn/wangle-prism). Obsidian Prism is implemented as a desktop appearance preset inspired by that reference.
