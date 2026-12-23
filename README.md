# Chip Pelican

Can frontier LLMs draw an RF/analog chip layout from a single sentence?

Live: **https://pelican.tokenzhang.com**

## Prompts

- **Standard:** `Generate an SVG of a 4-bit thermometer-coded 3-turn octagonal LC DCO chip layout.`
- **Virtuoso:** `Generate an virtuoso layout style SVG of a 4-bit thermometer-coded 3-turn octagonal LC DCO chip layout.`

## Develop & Deploy

```bash
npx wrangler dev     # local preview with Durable Object
npx wrangler deploy  # deploy to Cloudflare Workers
```

## License

[MIT](LICENSE)
