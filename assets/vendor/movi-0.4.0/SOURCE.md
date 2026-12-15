# Movi Player 0.4.0 · 兼容播放许可与对应源码

K-Vault 的本地兼容播放器使用 Movi Player（Apache-2.0）和含 FFmpeg 的
WebAssembly 模块，仅在需要兼容播放时加载。无需向第三方提交媒体或链接。
原生播放器和 M4S 配对不依赖此模块。浏览器原生解码、WebCodecs、WASM
可用性以及实际音视频编码都会影响可播放性。本构建不含 WMV/WMA 解码器。
组件按现状提供，无担保。以下源码下载和重链接均不需付费。

## 声明

- [上游完整声明](./LICENSE.txt)含 Apache-2.0、Signalsmith Stretch/Linear、
  FFmpeg、dav1d、zlib、HLS.js、dash.js、Shaka Player 的版权及许可说明。
- FFmpeg 原始授权 [LGPL-2.1-or-later](./COPYING.LGPL-2.1.txt)。就本次组合
  分发选择该授权允许的 [LGPLv3](./COPYING.LGPL-3.txt)，并附
  [GPLv3](./COPYING.GPL-3.txt)。上游 LGPL-2.1-or-later 授权保留。
  FFmpeg 静态链接于可替换的 movi.wasm；完整源与重链接材料见下方。
  你可修改库、重链接、替换这些组件、为调试修改而逆向工程。没有签名校验、
  数字锁或其他技术要求。K-Vault 自有代码继续按仓库许可提供。
- 依据 GPLv3 第 6(d) 条，由下列公开服务器提供对应源码；再分发者应随二进制
  保留等效免费访问、这些说明和许可证，并确保源码在所需期间持续可用；
  如任一地址失效，应在分发前提供等效镜像。离线再分发请一并提供完整源码。

## 对应源码与重链接材料

1. [Movi 源码（含 C/C++ 桥接、Signalsmith、TypeScript、锁文件和 Docker 构建脚本）](https://github.com/MrUjjwalG/movi-player/archive/054208c42382a323d337c72b179c94f434b82b28.tar.gz)
   · npm gitHead `054208c42382a323d337c72b179c94f434b82b28`，内容与 v0.4.0
   的 `2fa00e6c9a46c87c8fe9c5c7d3f190404c7cb214` 一致。
   [上游发布包](https://registry.npmjs.org/movi-player/-/movi-player-0.4.0.tgz)
   含原始分发文件及 dist/ffmpeg、dist/dav1d 静态库。
2. [FFmpeg n8.1.2 完整源码](https://github.com/FFmpeg/FFmpeg/archive/38b88335f99e76ed89ff3c93f877fdefce736c13.tar.gz)
   · `38b88335f99e76ed89ff3c93f877fdefce736c13`。版本见发布包
   dist/ffmpeg/include/libavutil/ffversion.h。libavcodec 62.28.102；
   配置见 docker/build-ffmpeg.sh，未指定 --enable-gpl 或 --enable-nonfree。
3. [dav1d 1.5.3 源码](https://code.videolan.org/videolan/dav1d/-/archive/b546257f770768b2c88258c533da38b91a06f737/dav1d-b546257f770768b2c88258c533da38b91a06f737.tar.gz)
   · `b546257f770768b2c88258c533da38b91a06f737`；
   [zlib 1.3.2 源码](https://github.com/madler/zlib/archive/da607da739fa6047df13e66a2af6b8bec7c2a498.tar.gz)
   （Emscripten USE_ZLIB=1）。JS 依赖按上游 package-lock.json 获取：
   dashjs 5.2.0、hls.js 1.6.16、shaka-player 4.16.34。
4. K-Vault 的适配器源码直接随应用分发：
   [父页读取模块](../../js/preview-media.js)、[隔离播放器](../../js/preview-media-frame.js)、
   [入口](../../js/preview-page.js)。仅通过 MessagePort 提供当前文件的有界范围，
   不把地址、文件名、密码或访问令牌传给播放器。

### 自行重建或更换 FFmpeg

下面是可选的上游重建流程，部署 K-Vault 本身不需 npm 或 Docker。
使用具备 Docker Compose、Node.js 和 npm 的机器，在全新目录中：

```sh
git clone https://github.com/MrUjjwalG/movi-player.git
cd movi-player
git checkout 054208c42382a323d337c72b179c94f434b82b28
git clone --depth 1 --branch n8.1.2 https://github.com/FFmpeg/FFmpeg.git ffmpeg-source
# 可在 ffmpeg-source 内修改或替换 FFmpeg，然后编译并静态重链接。
mkdir -p dist/wasm
docker compose build build
docker compose run --rm -e FFMPEG_SRC=/src/ffmpeg-source -e FORCE_FFMPEG=true -e FORCE_DAV1D=true build
npm ci --ignore-scripts
npm run build:ts
```

可在上游 docker/Dockerfile 中替换 dav1d 来源、在 docker/build-ffmpeg.sh 中调整
编译参数和链接选项。该脚本编译 wasm/ 下桥接对象，再以 em++ 链接 FFmpeg，
产生 dist/wasm/external/movi.js 及 movi.wasm。scripts/build-standalone.js 将
配套胶水并入 dist/element.slim.js，复制独立模块到 dist/movi.wasm。上游使用
emscripten/emsdk:latest，工具版本会变，不承诺重建产物逐字节相同。

将新构建的 dist/element.slim.js 和 dist/movi.wasm **一起**替换本目录同名文件并
刷新浏览器。无需修改 K-Vault 或解除安全策略。K-Vault 仅对上游 JS 做以下修改：
移除 Google Fonts 的 Inter 样式 @import；在 requestWakeLock 方法开头直接返回，
不请求保持屏幕唤醒；去掉行尾空白并在文件顶部添加修改声明。重建时可等效地在
上游 src/render/MoviElement.ts 和 src/core/MoviPlayer.ts 中应用这两项行为修改。
WASM 未修改。

### 分发校验值（SHA-256）

```
1111a8cd978e5989b0fb8f25d1fb2675df85892f4eb84ca9bccba180b1c61011  movi-player-0.4.0.tgz
f8a769c0b346f030f562f7fb10333d1c4ba95b689fb83694097a274d85dbd3cf  dist/element.slim.js (upstream)
b3745456105c18eaf736b6cceb4a3bfd4559b38f04095601e4164ac9054f535a  element.slim.js (K-Vault)
ab2d308ee67c1291abee44e505c7dfb6304a93f46b2eaad2771a628a3abe4589  movi.wasm
ea3f732c7310bc1a3bdab94e82b9ed0addb63efbdb8175611a184bf07ef9bfee  LICENSE.txt
```
