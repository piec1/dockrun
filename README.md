# Dockrun 🏃

**Tell it how long you want to run. It hands you a route.**

A run planner for downtown Toronto. Take a Bike Share bike to the start, run one easy line along the water, then grab a bike at the end and ride home. If home is close, you jog instead.

**[Try it on your phone → piec1.github.io/dockrun](https://piec1.github.io/dockrun/)**

<img src="docs/screenshot.jpg" width="300" alt="Dockrun on a phone: a green route along the Toronto waterfront, a map key, and a card that says Waterfront to Sherbourne Common, 3.8 km">

## How it works

1. Open it and drop a pin on home.
2. Pick 20, 30, 45, 60 or 90 minutes.
3. Get a run. Swipe left for another, swipe right to save it.

That's it.

## Why it's nice

- **Nothing to memorize.** Each run goes from A to B in one straight line, with one turn at most.
- **Few traffic lights.** Routes with fewer lights win.
- **Live Bike Share counts.** See how many bikes are at the dock before you walk over.
- **Lit paths after dark.** Once it's dark, it only picks routes with lights.
- **Close start? Jog it.** If the start is about 1.5 km away or less, you jog there and it counts as part of the run.

## Good to know

- Downtown Toronto only: the waterfront, Cherry Beach, the Don and Humber trails, the Beaches.
- Your home stays on your phone. No account, and nothing is sent anywhere.
- Bike rides stay under your Bike Share pass time, so you don't pay extra.
- Free. On iPhone, tap Share → Add to Home Screen and it opens like an app.

## Under the hood

A small web app with no backend. Routes come from a hand-picked set of trail stretches, and dock counts come straight from Bike Share Toronto's public feed.

```bash
npm install
npm run dev
```
