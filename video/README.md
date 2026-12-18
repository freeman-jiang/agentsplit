# From Chat to Ledger

The film uses the web components with a synthetic group. The clock in `film.tsx` sets each frame in seconds. The landing page keeps its own timer. The camera in `motion.ts` compensates for the larger layout size so that text stays sharp as each card turns.

The separate 3D cut and its render instructions remain at commit `2b18ff0d` on this branch.

The phone shows the web agent card at 390 CSS pixels. The laptop has a 1024-pixel screen and shows the desktop components at 116% zoom. Both frames move with their contents.

The [receipt photograph](https://commons.wikimedia.org/wiki/File:L%27Oro_di_Napoli_-_January_2025_-_Sarah_Stierch_22.jpg) is available under CC0 1.0. The film uses a crop of the items and total. The photo stays in the composer during dictation. The chat sends the photo and transcript together. Pizza refers to the Margherita and meatballs to the polpette. The agent reads the photo and records exact shares in AgentSplit. The expense has no file attachment.

The item prices in `dinner.ts` determine the shares. The receipt shows $52.45, including $4.45 in tax. The payer reports a separate $10 tip during dictation. The product splitter allocates $62.45 in proportion to the three dish prices. The payer covers $18.22 for the polpette. Bob owes $28.62 for the Margherita and Alice owes $15.61 for the tiramisu. Each person paid one earlier bill of $66. Each owes $22 on each bill, so the earlier balances are zero.

The dashboard shows the latest three expenses and the viewer’s totals by currency. Bob paid €108 for train tickets in Paris. The viewer paid £72 for concert tickets in London. Each group splits its bill three ways. The dashboard keeps these totals separate from the Roommates balance in dollars.

The payment form validates both repayments. The film computes the new balances from the ledger after each payment. The chart keeps the original $44.23 scale while the numbers count down.

## Render

1. Install the dependencies and build the app as described in [Building AgentSplit](../docs/BUILDING.md).
2. Check the film with `direnv exec . bun check --no-script -p video/tsconfig.json`.
3. Render the film to a file outside the checkout.

```sh
direnv exec . nix shell --inputs-from . nixpkgs#ffmpeg -c \
  timeout 600 bun video/render.ts /tmp/agentsplit-v1.8.mp4 0 31.25 60 2 --workers 4
```

The arguments after the output path are start time in seconds, duration in seconds, frames per second and capture scale. Scale 2 captures 3840 × 2160 pixels. FFmpeg reduces each frame to 1920 × 1080 pixels before encoding the silent H.264 video.

For a quick check, render individual frames. Supply a directory, the timestamps in seconds and the scale.

```sh
direnv exec . timeout 90 bun video/render.ts --stills /tmp/agentsplit-frames 0.7,1.82,2.6,3.8,4.16,4.99,7.1,10.95,14.32,19.3,22.17,25.55,30.83 2
```
