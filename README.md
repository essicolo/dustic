![Dustic's home page, with two albums and the player bar](static/screenshot01.png)

# Dustic

Dustic is a free music player for the [Internet Archive](https://archive.org/), [FunkWhale](https://funkwhale.audio/) servers and your own cloud folders. It runs in the browser at **[dustic.app](https://dustic.app)**, and there is no account to create.

The Internet Archive holds millions of recordings: live concerts, vinyl rips, field recordings, old radio, audiobooks, podcasts. Its website is built for archiving more than for listening. Dustic adds what a music player has: a queue, playlists, favorites, downloads and playback with the screen off.

To hear something right away, try the [post-rock intro](https://dustic.app/curated/post-rock-intro) or the [Western classic curse](https://dustic.app/curated/classic-curse) playlist. The [Dustic magazine](https://dustic.bearblog.dev/) writes about finds from the archive.

## What it does

- Searches the Internet Archive and any FunkWhale servers you add.
- Plays audio from your own storage over WebDAV (Koofr, Nextcloud, pCloud and others).
- Downloads tracks, or whole WebDAV folders, for offline listening.
- Keeps playing when the queue runs out, following rules you can adjust: same artist, same decade, similar genre, your favorites, random.
- Installs on a phone or computer as a web app.

The interface is available in English and French.

## Your data

Favorites, playlists, history and settings are stored in your browser. Clearing the browser's data erases them, so export your profile from time to time (it is a JSON file), or sync it to a WebDAV server.

Dustic does not track you: there are no accounts, no ads, no analytics scripts and no user database, and nothing you search for, play or save is recorded. Like any web host, Cloudflare sees the requests made to dustic.app and reports overall traffic.

Some requests do pass through other servers:

- FunkWhale audio and all WebDAV traffic, including your WebDAV credentials, go through a proxy on dustic.app, because browsers block many of these requests when made directly. The code is in [`src/routes/api`](src/routes/api).
- Internet Archive searches and audio normally go straight from your browser to archive.org. Downloads fall back to the proxy if the direct request fails.
- Many cover images are resized by [images.weserv.nl](https://images.weserv.nl/).
- When a track has no cover, Dustic may look up its title, artist and album on Deezer, through the proxy.

## Development

Dustic is written in TypeScript with SvelteKit, Tailwind CSS and daisyUI. CI runs on Node 22.

```bash
git clone https://github.com/essicolo/dustic.git
cd dustic
npm install
npm run dev
```

The app is then at http://localhost:5173.

| Command | What it does |
|---|---|
| `npm run check` | Type and Svelte checks |
| `npm test` | Unit tests |
| `npm run test:e2e` | Browser tests, with Playwright |
| `npm run test:archive` | Tests against the live Internet Archive |
| `npm run build` | Production build |

[`AI_RULES.md`](AI_RULES.md) lists the project's conventions, for people as well as for coding agents.

The site is hosted on Cloudflare Pages, which deploys `main` and builds a preview for each pull request. To host your own copy, use a platform that runs SvelteKit server routes: without the proxies, FunkWhale audio and WebDAV do not work.

If you are building your own Internet Archive player, [docs/internet-archive](docs/internet-archive) describes how its search, items and files behave in practice, with test cases usable from any language.

## Contributing

Please [open an issue](https://github.com/essicolo/dustic/issues) before starting on a change, so we can discuss it first.

## License

[GPL-3.0](LICENSE)
