# Prem Auction

An online football auction party game. Every manager gets $100 to bid on Premier League players past and present (about 2,000 of them, with FIFA-style ratings and face stats), builds an XI, picks tactics, then watches a full home-and-away league play out on a live 2D pitch.

- 2 to 20 managers per room, each on their own phone or laptop, joining with a 4-letter code.
- Four live auction rounds: defenders, midfielders, forwards, goalkeepers. Bid +1, +5, +10 or all in; every bid resets the clock; skip players you don't want.
- Formation decides how many players of each group you can buy. Change shape afterwards; players out of position lose rating.
- Tactics: a mentality (aggressive, balanced, cautious) plus a style (Tiki-Taka, Gegenpress, Counter Attack, Wing Play, Long Ball, Park the Bus). Styles counter each other and depend on your players' stats.
- Live matches at x1, x4, x10 or x25 with commentary, live table, top scorers and end-of-league awards.
- A community roster with PINs and an all-time leaderboard (leagues with 7+ managers count).

## Run it locally

Needs Node.js 18 or newer.

```
npm install
npm start
```

Open http://localhost:3000. Without `DATABASE_URL` the roster and leaderboard are saved to `.community.json`.

Test helpers:

```
npm test                      # headless engine test: full games, kicks, sim balance
node test/bots.js ABCD 3      # add 3 bot managers to room ABCD
node test/balance.js 300 6    # 300 whole games with 6 bot managers: how close the leagues are
node test/pitch-sim.js 4      # match animation at x4: every goal reaches the net, nothing teleports
```

## Deploy (Render + Neon, both free)

1. **Database.** Create a free project at neon.tech and copy its connection string (starts with `postgresql://`).
2. **Code.** Push this folder to a GitHub repository.
3. **Server.** On render.com choose New, then Blueprint, and pick the repository. Render reads `render.yaml`. When asked, set:
   - `DATABASE_URL`: the Neon connection string
   - `ADMIN_PASSWORD`: a password only you know, for `/admin.html`
4. Share the `https://<name>.onrender.com` link.

The free Render plan sleeps after 15 minutes without visitors; the first visit after that takes about a minute to wake up. The leaderboard is safe in Neon.

### Instant-loading page (optional, free)

The page can also run as a free Render static site, which never sleeps. It opens straight away and shows "Waking up the game server" until the game server answers, then carries on by itself.

1. Create a Static Site from this repo with build command `npm install --omit=dev && node scripts/build-static.js`, publish directory `dist`, and the setting `SERVER_URL` = the game server's address (e.g. `https://prem-auction.onrender.com`). If you deploy with the Blueprint, `render.yaml` already describes it as `prem-auction-site`.
2. On the game server, set `ALLOWED_ORIGINS` to the static site's address (e.g. `https://prem-auction-site.onrender.com`), so it accepts players from there.
3. Share the static site's link instead of the game server's.

## Admin

Open `/admin.html` and enter `ADMIN_PASSWORD` to add community members, approve newcomers, rename, reset PINs, merge duplicate profiles and delete profiles.

## Files

- `server.js`: Express + Socket.IO server and community API
- `community.js`: roster, PIN sign-in, leaderboard storage
- `shared/rules.js`: positions, formations, tactics, position fit, data parsing
- `shared/sim.js`: match engine
- `shared/game.js`: room state machine (lobby, auction, setup, league)
- `shared/data/*.txt`: the footballer database
- `public/`: the web client
