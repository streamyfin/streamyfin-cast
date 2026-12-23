<p align="center">
  <img src="https://raw.githubusercontent.com/streamyfin/.github/refs/heads/main/streamyfin-github-banner.png" alt="Streamyfin" width="100%">
</p>

<h1 align="center">Cast receiver</h1>

<p align="center">
  The page a Google Cast device loads when you cast to it from <a href="https://github.com/streamyfin/streamyfin">Streamyfin</a>.
</p>

<p align="center">
  <a href="https://github.com/streamyfin/streamyfin-cast/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/streamyfin/streamyfin-cast?style=flat-square&color=9334E9"></a>
  <a href="https://discord.streamyfin.app"><img alt="Discord" src="https://img.shields.io/badge/Discord-join-5865F2?style=flat-square&logo=discord&logoColor=white"></a>
</p>

## What it does

It plays media from your Jellyfin server on the TV and reports playback to the server.

This is a web receiver, as the [Google Cast documentation](https://developers.google.com/cast/docs/overview)
calls it. Nothing is installed on the TV: the device opens this page when a cast session starts.

### Two channels

| Channel | Address                                                 | What it serves                                                               |
| ------- | ------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Stable  | `https://streamyfin.github.io/streamyfin-cast/release/` | The latest release: a signed tag, approved by an admin before it goes online |
| Beta    | `https://streamyfin.github.io/streamyfin-cast/beta/`    | The head of `main`, a few minutes after every merge, without a second review |

The Streamyfin app chooses the channel. Each address serves a `version.json` that says which build is online
and a `SHA256SUMS` that lists every file of the build. [`RELEASING.md`](RELEASING.md) explains how a build gets
there and how to check it.

### Where it comes from

This receiver is based on [jellyfin-chromecast](https://github.com/jellyfin/jellyfin-chromecast) v1.3.2, the
Cast receiver of the [Jellyfin project](https://jellyfin.org). What Streamyfin changed is in the git history,
on top of the `upstream-v1.3.2` tag. The versions of this repository start at `v0.1.0`.

## Run it

You need Node 24 (see [`.nvmrc`](.nvmrc)) and npm.

```sh
npm ci
npm start
```

`npm start` serves a development build on port 9000.

## Contribute

Before you push, test, build and lint:

```sh
npm run test -- --run
npm run test:scripts
npm run build
npm run lint
```

The script tests also need `jq` and `sha256sum` on your machine.

[`CONTRIBUTING.md`](CONTRIBUTING.md) explains the rest, and how to try a build on a real device.

## Questions and bugs

Open an issue in the [Streamyfin repository](https://github.com/streamyfin/streamyfin/issues), and say which
device you cast to. To report a vulnerability, see [`SECURITY.md`](SECURITY.md).

## License

GPL-2.0-or-later, the same license as jellyfin-chromecast. See [`LICENSE.md`](LICENSE.md).
