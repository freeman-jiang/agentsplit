# From Chat to Ledger

The film uses the web components with a synthetic group. The clock in `film.tsx` sets each frame in seconds. The landing page keeps its own timer. The camera in `motion.ts` compensates for the larger layout size so that text stays sharp as each card turns.

The separate 3D cut and its render instructions remain at commit `2b18ff0d` on this branch.

The draft uses a synthetic receipt. The item prices in `dinner.ts` determine the three shares. The payer covers $84, including $24 for their own order. Sam owes $28 and Alex owes $32. Each person paid one earlier bill of $66. Each owes $22 on each bill, so the earlier balances are zero.

The dashboard shows the latest three expenses and the viewer’s totals by currency. Sam paid €108 for train tickets in Paris. The viewer paid £72 for concert tickets in London. Each group splits its bill three ways. The dashboard keeps these totals separate from the Roommates balance in dollars.

The payment form validates both repayments. The film computes the new balances from the ledger after each payment. The chart keeps the original $60 scale while the numbers count down.

## Render

1. Install the dependencies and build the app as described in [Building AgentSplit](../docs/BUILDING.md).
2. Check the film with `direnv exec . bun check --no-script -p video/tsconfig.json`.
3. Render the film to a file outside the checkout.

```sh
direnv exec . nix shell --inputs-from . nixpkgs#ffmpeg -c \
  timeout 600 bun video/render.ts /tmp/agentsplit-v1.5-DRAFT.mp4 0 32.25 60 2 --workers 4
```

The arguments after the output path are start time in seconds, duration in seconds, frames per second and capture scale. Scale 2 captures 3840 × 2160 pixels. FFmpeg reduces each frame to 1920 × 1080 pixels before encoding the silent H.264 video.

For a quick check, render individual frames. Supply a directory, the timestamps in seconds and the scale.

```sh
direnv exec . timeout 90 bun video/render.ts --stills /tmp/agentsplit-frames 0,1.95,2.75,5.8,7.9,9.7,11.8,15,20.4,23.5,26.6,28.3,31.8 2
```
