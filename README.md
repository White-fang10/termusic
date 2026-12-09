# TERMUSIC

TERMUSIC is a command-driven terminal music player. Local files play through MPV. YouTube discovery uses the official YouTube Data API v3, and selected videos play in a separate visible browser companion using the official YouTube IFrame Player API.

## YouTube setup

Enable YouTube Data API v3 in a Google Cloud project, create an API key, and put it in `.env` as `YOUTUBE_API_KEY`. `.env` is ignored by Git. Discovery needs the key; embedded playback does not use or expose it.

The browser companion starts on the first YouTube playback request. Its address is bound to `127.0.0.1` on a temporary port. The companion uses a per-run session token sent in authenticated request headers, never in the browser URL. Keep the browser page open while controlling YouTube playback from TERMUSIC. The visible YouTube player retains its native controls, branding and advertisements.

Browser autoplay rules may require clicking Play in the visible player. TERMUSIC reports this state and waits for the player to confirm playback; it does not simulate a gesture. `/volume` changes the MPV or YouTube player volume. It does not change the operating-system master volume.

## Windows behavior

On Windows TERMUSIC resolves `mpv.com` as its MPV console launcher. This is intentional: `mpv.exe` is the GUI launcher and does not provide the same visible console behavior. Add the MPV directory to `PATH`, or set `TERMUSIC_MPV_PATH` to the full path, for example `D:\Tools\mpv\mpv.com`.

The visible YouTube companion opens in the Windows default browser through `cmd.exe`'s `start` command. If it does not open, TERMUSIC prints the `http://127.0.0.1:<port>` address for manual use. The bridge binds only to IPv4 loopback; it does not listen on LAN interfaces. Exiting TERMUSIC closes the local bridge and MPV process and requests that the companion stop YouTube playback.

## Additional catalog providers

`/providers` lists YouTube, SoundCloud, and Spotify catalog integration status. `/provider <id>` selects the provider used by `/search`; search results can be queued together with local tracks.

SoundCloud search uses the official API. Configure `SOUNDCLOUD_CLIENT_ID` and `SOUNDCLOUD_CLIENT_SECRET` in the ignored `.env` file, or supply an access token. Spotify search uses the official Web API. Configure `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`, or a short-lived `SPOTIFY_ACCESS_TOKEN`; `SPOTIFY_MARKET` can select a market. Keep all credentials private. Client-credentials access is for catalog data only.

SoundCloud and Spotify results are currently metadata references: TERMUSIC does not advertise playback for them. SoundCloud playback needs an official visible widget with attribution; Spotify playback requires user OAuth, an eligible Premium account, and an active Spotify device. Neither provider's audio is extracted or passed to MPV. Spotify preview clips are not used.

## Commands

Use `/help` in the terminal. YouTube search is `/search <query>`; select a result, then use `/play <queue-number>`. Local files can be added with `/add <file-path>`. `/seek <seconds>` seeks the current player.
