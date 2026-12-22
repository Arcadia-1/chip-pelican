# Chip Pelican

The **"Pelican riding a bicycle"** probe for frontier LLMs in RF / analog / mixed-signal IC layout.

**Live site:** https://pelican.tokenzhang.com

## The Prompt

> Generate an SVG of a 4-bit thermometer-coded 3-turn octagonal LC DCO chip layout.

Every model is tested zero-shot with the same single sentence, no extra rules or EDA/PDK loop, producing a pure standalone SVG.

## Features

- **Zero-Login Blind PK Arena** — Side-by-side blind matchups with Swiss close-Elo pairing, provisional fast-tracking for newly added models, 1-click voting (or `←` / `↓` / `→` + `Enter`), and regularized Bradley-Terry Elo ratings stored in Cloudflare Durable Objects (SQLite).
- **Live Tier List (`S` – `F`)** — Driven by live Blind PK Elo (`S` tier requires `#1` with `≥ 5` battles, `≥ 1700` Elo, and a `≥ +25` Elo lead over `#2`). Drag cards between tiers to build and export your own **My Ranking** PNG (`My Tier PNG`).
- **Compare Studio (`2-up` / `3-up` / `2×2`)** — WYSIWYG high-res PNG collage builder with instant clipboard copy and right-click PNG copy on any layout.
- **Full-Screen Lossless SVG Inspector** — Zoom up to 1000%, pan, inspect geometry, and download raw SVGs.

## Repo Layout

```text
src/worker.js      Cloudflare Worker + VotesDO (SQLite Durable Object for votes, Blind PK, analytics)
public/index.html  Main app shell
public/app.js      Blind PK, Tier List, drag-to-rank, Compare Studio, and PNG exporters
public/style.css   UI styles
public/models.json Model catalog (26 models across OpenAI, Google, Anthropic, China labs)
public/svgs/       Raw 1-shot SVGs for every model
wrangler.jsonc     Cloudflare Workers deployment config
```

## Local Development & Deploy

Requires Node.js and Wrangler (`npx wrangler`).

```bash
# Run locally with an isolated local Durable Object
npx wrangler dev

# Deploy to Cloudflare Workers
npx wrangler deploy
```

## Contributing a New Model

PRs adding newly released frontier models are welcome:

1. Run the exact prompt above zero-shot at the model's flagship setting and save the raw SVG to `public/svgs/<model-id>.svg`.
2. Add the model entry to `public/models.json`, `PROVIDER_DISPLAY_ORDER` in `public/app.js`, and `VALID_MODELS` in `src/worker.js`.
3. Open a pull request with a screenshot of the rendered SVG.

## License

MIT — see [LICENSE](LICENSE).
