# Windows desktop wrapper

The Electron app hosts the existing Vite production build in Chromium. It is a
desktop distribution option, not a native renderer or a performance upgrade.
The game's rendering and simulation code remain unchanged.

## Build and run

Requirements: Windows x64, Node.js 24, and npm.

```powershell
npm ci
npm run desktop:test
npm run desktop:run
```

`desktop:run` runs the private Vite build before opening the desktop window.
To create the interactive x64 NSIS installer:

```powershell
npm run desktop:package
```

The installer is written to `release/desktop/Claude-of-Tanks-Setup-<version>-x64.exe`.
That output directory is ignored by Git.

The desktop shell serves the built files from `127.0.0.1:43187`. The stable
loopback origin keeps root-relative asset URLs working and preserves browser
storage such as saved settings between launches, while providing a secure
context for browser features such as WebRTC. The server serves only files inside
`dist/`, rejects other HTTP methods, and applies the same global security
headers as the website. Electron's renderer has Node integration disabled,
context isolation and sandboxing enabled, and external links open only in the
system browser over HTTPS. If another program already uses that port, startup
shows the bind error instead of silently switching origins and losing settings.

## License and distribution

The installer includes Reserved Content and is intended only for private,
non-commercial evaluation, gameplay, education, or experimentation as allowed
by the [Proprietary Content License](../LICENSES/Proprietary-Content-License.txt).
Do not publish, sell, sublicense, or distribute the installer or its contents
without prior written permission from the copyright owner. The installer also
includes the project and attribution notices.
