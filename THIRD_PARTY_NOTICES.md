# Third-party notices

## ai-memory

The patches in [late-session-end.patch](memory-failover/late-session-end.patch)
and [afterpage-tray.patch](memory-failover/desktop/afterpage-tray.patch)
contain excerpts from [ai-memory](https://github.com/Kiasma1/ai-memory/tree/617c0e086875b138f8d925c8333256397d381fef).
Upstream material retains its original MIT license, reproduced below.
The root license applies to original Afterpage contributions.

MIT License

Copyright (c) 2026 Fabio Akita

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Other components

The brand guide uses Noto Sans SC lettering (SIL Open Font License 1.1).
No standalone font installer is included. Rust dependencies are identified in
[Cargo.lock](memory-failover/desktop/Cargo.lock) and are governed by their
respective licenses. The Windows x64 installer also contains these upstream artifacts.

- [ai-memory v3.7.5](https://github.com/akitaonrails/ai-memory/releases/tag/v3.7.5), unmodified Windows x64 server. See engine/aim-LICENSE.txt.
- [Node.js v24.22.3](https://nodejs.org/dist/v24.22.3/), unmodified win-x64/node.exe. The full notices are included in engine/Node-LICENSE.txt.
- [Microsoft WebView2 Evergreen Bootstrapper](https://developer.microsoft.com/microsoft-edge/webview2/). Microsoft terms apply.

The managed runtime retrieves [uv](https://github.com/astral-sh/uv), a standalone CPython distribution, [Hindsight API Slim 1.4.1](https://pypi.org/project/hindsight-api-slim/1.4.1/), [pg0-embedded](https://pypi.org/project/pg0-embedded/0.18.1/) and other pinned wheels from their distributors. See [Windows dependencies](memory-failover/desktop/hs-requirements.txt) and the respective licenses installed alongside those components. No third-party project or runtime is relicensed under Afterpage's license.

## Project license source

[MITNC-1.1](https://github.com/the-shop/mitnc/blob/ae1b101db4b537710ae8634c95a265a903932d22/LICENSE),
adopted with the project's own copyright notice.
