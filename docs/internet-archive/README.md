# Playing audio from the Internet Archive

What an audio player needs to know about archive.org that is easy to get
wrong. It is independent of any language or framework: Dustic is one
implementation.

Unless a line says otherwise, it was measured against the live service on
2026-12-08. The archive can change; [`cases.json`](cases.json) and
[`fixtures/`](fixtures) let you check.

## The four URLs

| Purpose | URL | Notes |
|---|---|---|
| Search | `/advancedsearch.php?q=…&fl[]=…&rows=…&page=…&output=json` | `Access-Control-Allow-Origin: *` |
| One item | `/metadata/<identifier>` | Same. Metadata and file list together |
| A file | `/download/<identifier>/<path>` | 302 to a data node. CORS and `Range` (206) work |
| Artwork | `/download/<identifier>/__ia_thumb.jpg` | No CORS header on the image itself |

## Search

### Errors arrive as successes

A query the engine cannot run answers **HTTP 200** with `{"error": "…"}` and no
`response`. Check for it; the status code will not tell you.

These typed inputs broke the query:

| Input | Answer | Send instead |
|---|---|---|
| `guns n' roses`, `rock 'n' roll`, `'round midnight` | `[BACKEND_ERROR]` | Drop apostrophes that start or end a word. `o'connor` is fine |
| `AC/DC` | `[BACKEND_ERROR]` | Replace `/` with a space |
| `sunn o)))`, `jazz (live`, `"pink floyd` | Syntax error | Remove unbalanced `(` `)` `"` |

`?` and `*` are wildcards (`what? is this` finds nothing).

### A field has no fixed type

Uploaders can repeat any field. In 500 results for one query:

| Field | Seen as |
|---|---|
| `identifier`, `title` | string |
| `creator`, `subject` | string, list, or absent |
| `date` | string or absent; **rarely a list** (2 results in 896) |
| `format`, `collection` | list |
| `downloads` | number |

Accept string, list and absent everywhere, and drop one odd field rather than
rejecting the whole response. `collection` also holds `fav-<username>` entries:
do not display them.

### The archive will not rank for you

Plain words match descriptions and reviews as well as titles and creators, so a
search for an artist is headed by radio shows that mention them. Among the first
50 results, this many were by the artist:

| Query | Plain words | `title^4`, `creator^3` boosts | `creator^1000` boost |
|---|---|---|---|
| leonard cohen | 1 | 0 | 0 |
| nick drake | 1 | 0 | 0 |
| tori amos | 7 | 2 | 8 |
| explosions in the sky | 1 | 1 | 0 |

Boosts (`^`) change the order but do not bring the artist forward. Field queries
do match precisely, so rank on your side. What Dustic does
([`ranked.ts`](../../src/lib/services/ia/ranked.ts)):

1. Two queries that do not overlap. **Strong:** every word is in `title` or
   `creator`, or the phrase is a `subject`. **Mentions:** everything else that
   matches.
2. Fetch strong matches 500 at a time, `sort[]=downloads desc`.
3. Inside a block, order by where the words were found: the first creator is
   exactly that name (or `Last, First`), then credited, title, subject,
   scattered, and spoken-word programmes last.
4. Page through strong, then mentions. Nothing repeats and nothing is hidden.

Do not show only the strong matches: some artists then fit on a single page.

### Concerts are not `mediatype:audio`

The Live Music Archive (`collection:etree`, about 298,000 concerts) uses
`mediatype:etree`. Filtering on `mediatype:audio` excludes **all** of it:

| `creator:"Mogwai" AND …` | Results |
|---|---|
| `mediatype:audio` | 64 |
| `mediatype:etree` | 499 |
| `mediatype:(audio OR etree)` | 563 |

### Paging and speed

- `page × rows` may not exceed 10,000: beyond, HTTP 507 `[DEEP_PAGING]`. Use the
  [scraping API](https://archive.org/help/aboutsearch.htm) to go further.
- Parallel requests are not reliably parallel. Six searches took 0.5 s in one
  run and 4.9 s in another, finishing one second apart. Use few queries.
- Show first results before everything has arrived, and cancel superseded
  searches.
- Removed items can stay in the index for a while (seen during development; not
  reproducible on demand). A result is not proof that an item plays.

## Items

### Gone and withheld both answer 200

| Answer of `/metadata/<id>` | Meaning |
|---|---|
| `{}` | No such item (removed or never existed) |
| `{"is_dark": true, …}` | Withheld, often after a rights request. No files |

Do not treat a timeout or a 503 as either.

`metadata.date` can be a list here too
(`rimsky-korsakov-the-maid-of-pskov-1997-1994`).

### One track, several files

The archive derives other formats from an upload. Group by
`file.original ?? file.name` (without extension), not by file name alone:
LibriVox books carry `chapter.mp3`, `chapter.ogg` and `chapter_64kb.mp3`, and
grouping by name lists every chapter twice.

Formats seen: `VBR MP3`, `Ogg Vorbis`, `64Kbps MP3` (and 96 to 320),
`Flac`, `24bit Flac`, `WAVE`, `MPEG-4 Audio`.

### The titles are already there

Many file entries carry `title`, `track`, `album` and `creator` (about half of
11,000 audio files sampled). A derived file without a title can borrow its
original's. No extra request is needed. Tags can be badly encoded
(`GrÃ…nspan`).

`length` is seconds (`"2488.38"`) or `"m:ss"`; both are common.

### File names need encoding

Names can include folders, spaces, accents, `#` and `?`. Percent-encode each
segment and keep the `/`. Unencoded, a name with `#` or `?` answers 404.

```js
const url = `https://archive.org/download/${id}/` + name.split('/').map(encodeURIComponent).join('/');
```

### Stream-only items

Items with `access-restricted-item: "true"` (many Grateful Dead soundboards)
serve their MP3 files, but are meant for listening. Do not offer to download
them.

### Artwork

`/services/img/<id>` answers 200 with a placeholder picture
(`/images/notfound.png`) for an unknown identifier, so you cannot tell it from
real artwork. `__ia_thumb.jpg` fails instead, and you can draw your own.

## Checking a client

- [`cases.json`](cases.json): inputs and what a good client does with them.
  Plain data, so any language can run it.
- [`fixtures/`](fixtures): real responses, trimmed, for offline tests. Each
  records its request and date. Usernames and uploader details are removed.

Dustic runs the cases against the live archive every day:

```sh
npm run test:archive
```

A case marked `knownGap` describes something Dustic does not do yet. It is
expected to fail; when it starts passing, remove the mark.

When you find a new surprise, add a fixture and a case, then fix it.
