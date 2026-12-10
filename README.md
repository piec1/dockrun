# Dockrun 🏃

A personal phone web app for downtown Toronto: pick how long you want to run, get one plan.
Bike Share to a dock, run a curated route, grab a bike at the finish, ride home.

- No backend, no accounts. Settings and saved routes live in the phone's localStorage.
- Routes come from a hand-curated network (`data/network.yaml`) with avoid zones (`data/avoid.yaml`).
- Live dock counts come straight from Bike Share Toronto's public GBFS feed.
- After dark it only plans lit routes. In weekday rush it skips the busy ones.

## Commands

```bash
npm install
npm run dev        # local dev server
npm test           # generator tests
npm run network    # rebuild public/network.json from data/*.yaml (uses free OSRM + Overpass, cached in data/cache)
npm run icons      # regenerate home-screen icons
```

`/review.html` shows the whole route network on a map.

Pushing to `main` deploys to GitHub Pages.
